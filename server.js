require('dotenv').config(); 
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const fs = require('fs');

const app = express();
const port = process.env.PORT || 7860;

// 1. CẤU HÌNH CORS (Cho phép mọi nguồn)
app.use(cors({ origin: '*' }));

// 2. SETUP THƯ MỤC
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public', 'videos');

// Tạo thư mục nếu chưa có
[UPLOAD_DIR, PUBLIC_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// 3. CẤU HÌNH MULTER (Giảm giới hạn file xuống 100MB để tránh tràn ổ đĩa)
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => cb(null, `raw-${Date.now()}-${Math.round(Math.random() * 1E9)}.webm`)
});
const upload = multer({ 
    storage,
    limits: { fileSize: 100 * 1024 * 1024 } // Giới hạn file 100MB
});

// Serve file tĩnh để người dùng tải về
app.use('/videos', express.static(PUBLIC_DIR));

// Bộ nhớ tạm lưu trạng thái Job
const conversionJobs = {};

// CHỐT CHẶN: Biến trạng thái khóa máy chủ để chống quá tải
let isProcessing = false; 

// --- HÀM DỌN DẸP FILE RÁC (Chạy định kỳ) ---
setInterval(() => {
    const oneHourAgo = Date.now() - 60 * 60 * 1000;
    
    // Dọn thư mục public/videos
    fs.readdir(PUBLIC_DIR, (err, files) => {
        if (err) return;
        files.forEach(file => {
            const filePath = path.join(PUBLIC_DIR, file);
            fs.stat(filePath, (err, stats) => {
                if (!err && stats.ctimeMs < oneHourAgo) fs.unlink(filePath, () => {});
            });
        });
    });

    // Dọn thư mục uploads (file thô)
    fs.readdir(UPLOAD_DIR, (err, files) => {
        if (err) return;
        files.forEach(file => {
            const filePath = path.join(UPLOAD_DIR, file);
            fs.stat(filePath, (err, stats) => {
                if (!err && stats.ctimeMs < oneHourAgo) fs.unlink(filePath, () => {});
            });
        });
    });
}, 15 * 60 * 1000); // Chạy mỗi 15 phút


// 4. API XỬ LÝ VIDEO
app.post('/api/upload-and-convert', upload.single('video'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Không nhận được file video' });

    // KIỂM TRA CHỐT CHẶN: Nếu máy chủ đang bận xử lý video khác thì từ chối ngay
    if (isProcessing) {
        // Xóa ngay file vừa tải lên để tránh rác ổ cứng
        fs.unlink(req.file.path, () => {});
        return res.status(429).json({ error: 'Máy chủ đang xử lý một video khác. Vui lòng quay lại sau ít phút!' });
    }

    // Bật khóa máy chủ
    isProcessing = true;

    const jobId = Date.now().toString();
    const inputPath = req.file.path;
    const outputFileName = `video-${jobId}.mp4`; 
    const outputPath = path.join(PUBLIC_DIR, outputFileName);
    
    conversionJobs[jobId] = { status: 'processing', progress: 0 };

    // --- CẤU HÌNH FFMPEG "ĂN CHAY" (TỐI ƯU CHO GÓI MIỄN PHÍ) ---
    ffmpeg(inputPath)
        .outputOptions([
            // 1. Hình ảnh & Codec
            '-c:v libx264',
            '-preset ultrafast',     // Nén siêu tốc, không bắt CPU tính toán nhiều
            '-crf 28',               // Tăng CRF để file xuất ra nhẹ hơn
            
            // 2. Tương thích
            '-pix_fmt yuv420p',      
            '-movflags +faststart',  
            
            // 3. Kích thước & FPS (Giảm tải)
            '-r 24',                 // Hạ xuống 24 FPS (vẫn đủ mượt, giảm 20% lượng frame phải render)
            '-vf scale=854:-2',      // Hạ xuống 480p (độ phân giải web tiêu chuẩn, cực nhẹ cho server)
            
            // 4. Âm thanh
            '-c:a aac',              
            '-b:a 128k',             
            '-ar 44100',             
            
            // 5. Hiệu năng (QUAN TRỌNG NHẤT)
            '-threads 1'             // Ép FFmpeg chỉ được dùng 1 luồng CPU, chống đánh sập hệ thống
        ])
        .save(outputPath)
        .on('start', (commandLine) => {
            console.log(`[JOB ${jobId}] Bắt đầu render (Chế độ tối ưu RAM/CPU)`);
        })
        .on('end', () => {
            console.log(`[JOB ${jobId}] Hoàn tất.`);
            
            fs.unlink(inputPath, (err) => {
                if(err) console.error("Lỗi xóa file tạm:", err);
            });

            conversionJobs[jobId] = { 
                status: 'done', 
                downloadUrl: `/videos/${outputFileName}` 
            };
            
            // Mở khóa máy chủ cho người dùng tiếp theo
            isProcessing = false;
        })
        .on('error', (err) => {
            console.error(`[JOB ${jobId}] Lỗi FFmpeg:`, err.message);
            
            if (fs.existsSync(inputPath)) fs.unlink(inputPath, () => {});
            
            conversionJobs[jobId] = { status: 'error', message: 'Lỗi xử lý video' };
            
            // Mở khóa máy chủ nếu tiến trình gặp lỗi
            isProcessing = false;
        });

    res.json({ success: true, jobId: jobId });
});

// API Kiểm tra trạng thái
app.get('/api/status/:jobId', (req, res) => {
    const jobData = conversionJobs[req.params.jobId];
    if (!jobData) return res.status(404).json({ status: 'not_found' });
    res.json(jobData);
});

// API Chuyển đổi (Dùng chung logic)
app.post('/api/convert', upload.single('video'), (req, res) => {
    res.redirect(307, '/api/upload-and-convert'); 
});

app.get('/', (req, res) => res.send('Video Processing Server (Eco Mode) is Running...'));

app.listen(port, () => {
    console.log(`Server đang chạy tại cổng ${port}`);
});