import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import rateLimit from "express-rate-limit";
import multer from "multer";
import crypto from "node:crypto";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

const KLING_URL = "https://api-singapore.klingai.com";

app.use(helmet());
app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || true
}));
app.use(express.json({ limit: "100kb" }));

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

app.use("/api/", limiter);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/webp"
    ];
    cb(null, allowed.includes(file.mimetype));
  }
});

function auth(req, res, next) {
  const expected = process.env.APP_ACCESS_CODE;
  const supplied = req.headers["x-app-code"];

  if (!expected || !supplied) {
    return res.status(401).json({
      error: "Access denied"
    });
  }

  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(supplied));

  if (a.length !== b.length ||
      !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({
      error: "Invalid access code"
    });
  }

  next();
}

function cloudinarySignature(params, secret) {
  const text = Object.keys(params)
    .sort()
    .map(key => `${key}=${params[key]}`)
    .join("&");

  return crypto
    .createHash("sha1")
    .update(text + secret)
    .digest("hex");
}

function klingHeaders() {
  if (!process.env.KLING_API_KEY) {
    throw new Error("Kling API Key is missing");
  }

  return {
    "Authorization": `Bearer ${process.env.KLING_API_KEY}`,
    "Content-Type": "application/json"
  };
}

// Health Check
app.get("/", (req, res) => {
  res.json({
    app: "YaKot AI Video Maker",
    status: "running",
    provider: "Kling AI"
  });
});

// PHOTO UPLOAD
app.post(
  "/api/upload",
  auth,
  upload.single("image"),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          error: "Select an image first"
        });
      }

      const cloud = process.env.CLOUDINARY_CLOUD_NAME;
      const apiKey = process.env.CLOUDINARY_API_KEY;
      const secret = process.env.CLOUDINARY_API_SECRET;

      if (!cloud || !apiKey || !secret) {
        throw new Error("Cloudinary settings missing");
      }

      const timestamp = Math.floor(Date.now() / 1000);
      const folder = "yakot-ai-video";

      const params = { folder, timestamp };
      const signature = cloudinarySignature(params, secret);

      const form = new FormData();

      form.append(
        "file",
        new Blob([req.file.buffer], {
          type: req.file.mimetype
        }),
        req.file.originalname
      );

      form.append("api_key", apiKey);
      form.append("timestamp", String(timestamp));
      form.append("folder", folder);
      form.append("signature", signature);

      const response = await fetch(
        `https://api.cloudinary.com/v1_1/${cloud}/image/upload`,
        { method: "POST", body: form }
      );

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error?.message || "Image upload failed");
      }

      res.json({
        success: true,
        imageUrl: data.secure_url
      });

    } catch (error) {
      console.error("Upload:", error.message);
      res.status(500).json({
        error: error.message
      });
    }
  }
);

// CREATE VIDEO
app.post("/api/generate", auth, async (req, res) => {
  try {
    const {
      type,
      model,
      prompt,
      imageUrl,
      ratio,
      resolution,
      duration
    } = req.body;

    if (!["text", "image"].includes(type)) {
      return res.status(400).json({
        error: "Invalid video type"
      });
    }

    if (typeof prompt !== "string" ||
        !prompt.trim() || prompt.length > 2500) {
      return res.status(400).json({
        error: "Invalid prompt"
      });
    }

    if (!["9:16", "16:9", "1:1"].includes(ratio)) {
      return res.status(400).json({
        error: "Invalid aspect ratio"
      });
    }

    if (!["720p", "1080p"].includes(resolution)) {
      return res.status(400).json({
        error: "Invalid resolution"
      });
    }

    if (![5, 10, 15].includes(Number(duration))) {
      return res.status(400).json({
        error: "Invalid duration"
      });
    }

    let endpoint;
    let body;

    if (type === "text") {
      if (model !== "kling-3.0") {
        return res.status(400).json({
          error: "Text mode requires Kling 3.0"
        });
      }

      endpoint = "/text-to-video/kling-3.0";

      body = {
        prompt,
        settings: {
          resolution,
          aspect_ratio: ratio,
          duration: Number(duration),
          audio: "off",
          multi_shot: false
        },
        options: {
          watermark_info: {
            enabled: false
          }
        }
      };
    }

    if (type === "image") {
      if (model !== "kling-4.5-preview") {
        return res.status(400).json({
          error: "Image mode requires Kling 4.5 Preview"
        });
      }

      if (Number(duration) > 10) {
        return res.status(400).json({
          error: "Image mode currently limited to 10 seconds in this app"
        });
      }

      if (typeof imageUrl !== "string") {
        return res.status(400).json({
          error: "Image URL required"
        });
      }

      const parsed = new URL(imageUrl);

      if (parsed.protocol !== "https:" ||
          parsed.hostname !== "res.cloudinary.com") {
        return res.status(400).json({
          error: "Use an uploaded Cloudinary image"
        });
      }

      endpoint = "/image-to-video/kling-4.5-preview";

      body = {
        contents: [
          {
            type: "prompt",
            text: prompt
          },
          {
            type: "first_frame",
            url: imageUrl
          }
        ],
        settings: {
          duration: Number(duration),
          resolution
        },
        options: {
          watermark_info: {
            enabled: false
          }
        }
      };
    }

    const response = await fetch(KLING_URL + endpoint, {
      method: "POST",
      headers: klingHeaders(),
      body: JSON.stringify(body)
    });

    const data = await response.json();

    if (!response.ok || data.code !== 0 || !data.data?.id) {
      console.error("Kling create error:", data);
      return res.status(502).json({
        error: data.message || "Kling task creation failed"
      });
    }

    res.json({
      success: true,
      taskId: data.data.id,
      status: data.data.status
    });

  } catch (error) {
    console.error("Generate:", error.message);

    res.status(500).json({
      error: error.message || "Generation error"
    });
  }
});

// CHECK TASK STATUS
app.get("/api/status/:taskId", auth, async (req, res) => {
  try {
    const taskId = req.params.taskId;

    if (!/^[a-zA-Z0-9_-]{1,150}$/.test(taskId)) {
      return res.status(400).json({
        error: "Invalid task ID"
      });
    }

    const response = await fetch(
      KLING_URL + "/tasks?task_ids=" + encodeURIComponent(taskId),
      {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${process.env.KLING_API_KEY}`
        }
      }
    );

    const data = await response.json();

    if (!response.ok || data.code !== 0) {
      return res.status(502).json({
        error: data.message || "Kling status error"
      });
    }

    const task = data.data?.find(
      item => String(item.id) === String(taskId)
    );

    if (!task) {
      return res.status(404).json({
        error: "Task not found"
      });
    }

    const status = String(task.status || "").toLowerCase();

    // Extract generated video URL
    const videoUrl =
      task.task_result?.videos?.[0]?.url ||
      task.task_result?.video_url ||
      task.output?.[0] ||
      null;

    res.json({
      success: true,
      taskId,
      status,
      videoUrl: status === "succeeded" ? videoUrl : null,
      message: task.message || ""
    });

  } catch (error) {
    console.error("Status:", error.message);

    res.status(500).json({
      error: error.message || "Status check failed"
    });
  }
});

app.listen(PORT, () => {
  console.log(
    `YaKot Kling Video Server running on port ${PORT}`
  );
});
