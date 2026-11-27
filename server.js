// server.js - V-Creator Video Server v2.1 (Hardened: JWT HS256, CORS Whitelist, Signed Download, FFmpeg Timeout, Non-DoS)
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const ffmpeg = require('fluent-ffmpeg');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const app = express();
app.disable('x-powered-by');
const port = process.env.PORT || 7860;

const JWT_SECRET = (process.env.JWT_SECRET || '').trim();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://vouy.io.vn,https://www.vouy.io.vn')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

// 1. KHÓA CORS CHẶT VỀ DOMAIN VÔ ÚY
app.use(cors({
    origin: (origin, cb) => {
        if (!origin) return cb(null, true); // healthcheck / server-to-server
        if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
        return cb(new Error('Origin bị chặn bởi chính sách CORS'));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type']
}));

app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
});

// 2. XÁC THỰC JWT HS256 (KHÔNG CẦN CÀI THÊM THƯ VIỆN NGOÀI, DÙNG CHUNG JWT_SECRET VỚI NETLIFY)
function verifyJwtHS256(token) {
    if (!JWT_SECRET || JWT_SECRET.length < 16 || !token) return null;
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    const [hB64, pB64, sB64] = parts;
    try {
        const header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
        if (header.alg !== 'HS256') return null;

        const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${hB64}.${pB64}`).digest();
        const provided = Buffer.from(sB64, 'base64url');
        if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) return null;

        const payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
        const nowSec = Math.floor(Date.now() / 1000);
        if (payload.exp && nowSec >= payload.exp) return null;

        const email = String(payload.email || '').trim().toLowerCase();
        if (!email) return null;
        return { email, role: payload.role || 'user' };
    } catch (_) {
        return null;
    }
}

function requireAuth(req, res, next) {
    if (!JWT_SECRET || JWT_SECRET.length < 16) {
        return res.status(500).json({ error: 'Thiếu cấu hình JWT_SECRET (>= 16 ký tự) trên Render.' });
    }
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Thiếu token xác thực. Vui lòng đăng nhập lại.' });
    }
    const user = verifyJwtHS256(authHeader.slice(7).trim());
    if (!user) {
        return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' });
    }
    req.user = user;
    next();
}

// Ký chữ ký tải xuống tạm thời gắn chặt với jobId (hết hạn 1 giờ, hỗ trợ tốt thẻ <a> và iOS Safari)
function signDownloadToken(jobId, expSec) {
    return crypto.createHmac('sha256', JWT_SECRET).update(`dl:${jobId}:${expSec}`).digest('base64url');
}

function verifyDownloadToken(jobId, expStr, sig) {
    if (!JWT_SECRET || !expStr || !sig) return false;
    const expSec = Number(expStr);
    if (!Number.isFinite(expSec) || Math.floor(Date.now() / 1000) > expSec) return false;
    const expected = signDownloadToken(jobId, expSec);
    const a = Buffer.from(expected);
    const b = Buffer.from(String(sig));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// 3. SETUP THƯ MỤC (KHÔNG PUBLIC THƯ MỤC VIDEO THÔ RA NGOÀI)
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'public', 'videos');
[UPLOAD_DIR, OUTPUT_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Bộ nhớ tạm lưu trạng thái Job + khóa chống quá tải
const conversionJobs = new Map();
const JOB_TTL_MS = 60 * 60 * 1000; // 1 giờ
const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000; // Tối đa 10 phút/video chống treo khóa vĩnh viễn
let isProcessing = false;

// Kiểm tra bận TRƯỚC khi Multer đọc file lên đĩa (chống spam lấp đầy ổ cứng)
function rejectIfBusy(req, res, next) {
    if (isProcessing) {
        return res.status(429).json({
            error: 'Máy chủ đang xử lý một video khác. Vui lòng quay lại sau ít phút!'
        });
    }
    next();
}

// 4. CẤU HÌNH MULTER AN TOÀN (CHỈ CHẤP NHẬN VIDEO, TỐI ĐA 100MB)
const ALLOWED_VIDEO_MIMES = new Set([
    'video/webm', 'video/mp4', 'video/quicktime', 'video/x-matroska', 'video/ogg', 'application/octet-stream'
]);
const ALLOWED_VIDEO_EXT = new Set(['.webm', '.mp4', '.mov', '.mkv', '.ogv']);

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
        const ext = ALLOWED_VIDEO_EXT.has(path.extname(file.originalname || '').toLowerCase())
            ? path.extname(file.originalname).toLowerCase()
            : '.webm';
        cb(null, `raw-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 100 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const mime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
        const ext = path.extname(file.originalname || '').toLowerCase();
        if (!ALLOWED_VIDEO_MIMES.has(mime) && !ALLOWED_VIDEO_EXT.has(ext)) {
            return cb(new Error('Định dạng tệp không hợp lệ. Chỉ chấp nhận video WebM/MP4.'));
        }
        cb(null, true);
    }
});

// Dọn dẹp file rác + bản ghi conversionJobs định kỳ mỗi 15 phút
setInterval(() => {
    const cutoff = Date.now() - JOB_TTL_MS;

    for (const [id, job] of conversionJobs.entries()) {
        if ((job.createdAt || 0) < cutoff) {
            if (job.outputPath && fs.existsSync(job.outputPath)) {
                fs.unlink(job.outputPath, () => {});
            }
            conversionJobs.delete(id);
        }
    }

    [OUTPUT_DIR, UPLOAD_DIR].forEach(dir => {
        fs.readdir(dir, (err, files) => {
            if (err) return;
            files.forEach(file => {
                const filePath = path.join(dir, file);
                fs.stat(filePath, (stErr, stats) => {
                    if (!stErr && stats.ctimeMs < cutoff) fs.unlink(filePath, () => {});
                });
            });
        });
    });
}, 15 * 60 * 1000);

// 5. HANDLER XỬ LÝ VIDEO DÙNG CHUNG CHO CẢ /api/upload-and-convert VÀ /api/convert
function handleUploadAndConvert(req, res) {
    if (!req.file) return res.status(400).json({ error: 'Không nhận được file video' });

    if (isProcessing) {
        fs.unlink(req.file.path, () => {});
        return res.status(429).json({
            error: 'Máy chủ đang xử lý một video khác. Vui lòng quay lại sau ít phút!'
        });
    }

    isProcessing = true;

    const jobId = crypto.randomBytes(12).toString('hex');
    const inputPath = req.file.path;
    const outputFileName = `video-${jobId}.mp4`;
    const outputPath = path.join(OUTPUT_DIR, outputFileName);

    conversionJobs.set(jobId, {
        status: 'processing',
        progress: 0,
        ownerEmail: req.user.email,
        outputPath,
        createdAt: Date.now()
    });

    let settled = false;
    const releaseLock = () => {
        if (!settled) {
            settled = true;
            clearTimeout(killTimer);
            isProcessing = false;
        }
    };

    const command = ffmpeg(inputPath)
        .outputOptions([
            '-c:v libx264',
            '-preset ultrafast',
            '-crf 28',
            '-pix_fmt yuv420p',
            '-movflags +faststart',
            '-r 24',
            '-vf scale=854:-2',
            '-c:a aac',
            '-b:a 128k',
            '-ar 44100',
            '-threads 1'
        ])
        .save(outputPath)
        .on('start', () => {
            console.log(`[JOB ${jobId}] Bắt đầu render (${req.user.email})`);
        })
        .on('end', () => {
            console.log(`[JOB ${jobId}] Hoàn tất.`);
            fs.unlink(inputPath, () => {});
            const expSec = Math.floor((Date.now() + JOB_TTL_MS) / 1000);
            const sig = signDownloadToken(jobId, expSec);
            conversionJobs.set(jobId, {
                status: 'done',
                ownerEmail: req.user.email,
                outputPath,
                downloadUrl: `/api/download/${jobId}?exp=${expSec}&sig=${encodeURIComponent(sig)}`,
                createdAt: Date.now()
            });
            releaseLock();
        })
        .on('error', (err) => {
            console.error(`[JOB ${jobId}] Lỗi FFmpeg:`, err.message);
            if (fs.existsSync(inputPath)) fs.unlink(inputPath, () => {});
            if (fs.existsSync(outputPath)) fs.unlink(outputPath, () => {});
            conversionJobs.set(jobId, {
                status: 'error',
                ownerEmail: req.user.email,
                message: 'Lỗi xử lý video',
                createdAt: Date.now()
            });
            releaseLock();
        });

    // Timeout cứng 10 phút chống FFmpeg treo khóa server vĩnh viễn
    const killTimer = setTimeout(() => {
        if (settled) return;
        console.error(`[JOB ${jobId}] Quá thời gian xử lý (10 phút) -> Dừng FFmpeg.`);
        try { command.kill('SIGKILL'); } catch (_) {}
        if (fs.existsSync(inputPath)) fs.unlink(inputPath, () => {});
        if (fs.existsSync(outputPath)) fs.unlink(outputPath, () => {});
        conversionJobs.set(jobId, {
            status: 'error',
            ownerEmail: req.user.email,
            message: 'Video quá dài, vượt thời gian xử lý tối đa.',
            createdAt: Date.now()
        });
        releaseLock();
    }, FFMPEG_TIMEOUT_MS);

    res.json({ success: true, jobId });
}

app.post('/api/upload-and-convert', requireAuth, rejectIfBusy, upload.single('video'), handleUploadAndConvert);
app.post('/api/convert', requireAuth, rejectIfBusy, upload.single('video'), handleUploadAndConvert);

// 6. API KIỂM TRA TRẠNG THÁI (CHỈ CHỦ SỞ HỮU HOẶC SUPER ADMIN)
app.get('/api/status/:jobId', requireAuth, (req, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (!/^[a-f0-9]{24}$/i.test(jobId)) return res.status(400).json({ status: 'invalid' });

    const job = conversionJobs.get(jobId);
    if (!job) return res.status(404).json({ status: 'not_found' });
    if (req.user.role !== 'super_admin' && job.ownerEmail !== req.user.email) {
        return res.status(403).json({ error: 'Bạn không có quyền truy cập tiến trình này.' });
    }

    res.json({
        status: job.status,
        progress: job.progress,
        downloadUrl: job.downloadUrl,
        message: job.message
    });
});

// 7. API TẢI VIDEO AN TOÀN (XÁC THỰC BẰNG BEARER JWT HOẶC SIGNED DOWNLOAD URL 1 GIỜ)
app.get('/api/download/:jobId', (req, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (!/^[a-f0-9]{24}$/i.test(jobId)) return res.status(400).json({ error: 'Job ID không hợp lệ.' });

    const job = conversionJobs.get(jobId);
    if (!job || job.status !== 'done' || !job.outputPath || !fs.existsSync(job.outputPath)) {
        return res.status(404).json({ error: 'File video không tồn tại hoặc đã hết hạn.' });
    }

    let authorized = false;
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
        const user = verifyJwtHS256(authHeader.slice(7).trim());
        if (user && (user.role === 'super_admin' || user.email === job.ownerEmail)) {
            authorized = true;
        }
    }
    if (!authorized && verifyDownloadToken(jobId, req.query.exp, req.query.sig)) {
        authorized = true;
    }

    if (!authorized) {
        return res.status(401).json({ error: 'Liên kết tải xuống không hợp lệ hoặc đã hết hạn.' });
    }

    res.setHeader('Content-Disposition', `attachment; filename="vouy-video-${jobId.slice(0, 8)}.mp4"`);
    res.sendFile(job.outputPath);
});

app.get('/', (req, res) => res.json({ status: 'ok', service: 'V-Creator Video Server (Hardened)' }));

// Bắt lỗi CORS & Multer gọn gàng
app.use((err, req, res, next) => {
    if (err && err.message && err.message.includes('CORS')) {
        return res.status(403).json({ error: err.message });
    }
    return res.status(400).json({ error: err.message || 'Yêu cầu không hợp lệ.' });
});

app.listen(port, () => {
    console.log(`V-Creator Server (Hardened) đang chạy tại cổng ${port}`);
});
