
// api/extract-test.js

// ==========================================
// 1. ENVIRONMENT VARIABLES
// ==========================================

const path = require("path");

require("dotenv").config({
    path: path.resolve(process.cwd(), ".env.local"),
});

// ==========================================
// 2. FIREBASE ADMIN
// ==========================================

const {
    initializeApp,
    cert,
    getApps,
} = require("firebase-admin/app");

const {
    getAuth,
} = require("firebase-admin/auth");

const ADMIN_UID = "NsPNRUp7uBekM2c6u4RIFFPCF6I2";

const MAX_PDF_SIZE = 10 * 1024 * 1024;

const MAX_MODELS = 2;

const PRIMARY_MODEL = "gemini-3.8-flash";

// ==========================================
// 3. FIREBASE INITIALIZATION
// ==========================================

function initializeFirebase() {
    if (getApps().length > 0) {
        return;
    }

    const encoded =
        process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;

    if (!encoded) {
        throw new Error(
            "Firebase credentials missing. Check .env.local"
        );
    }

    let serviceAccount;

    try {
        serviceAccount = JSON.parse(
            Buffer.from(encoded.trim(), "base64").toString("utf8")
        );
    } catch {
        throw new Error(
            "Firebase service account JSON is invalid"
        );
    }

    if (
        !serviceAccount.project_id ||
        !serviceAccount.client_email ||
        !serviceAccount.private_key
    ) {
        throw new Error(
            "Firebase service account fields are incomplete"
        );
    }

    initializeApp({
        credential: cert(serviceAccount),
    });

    console.log("Firebase initialized successfully");
}

// ==========================================
// 4. GOOGLE DRIVE FILE ID
// ==========================================

function extractDriveFileId(url) {
    let parsed;

    try {
        parsed = new URL(url);
    } catch {
        return null;
    }

    const allowedHosts = [
        "drive.google.com",
        "docs.google.com",
    ];

    if (!allowedHosts.includes(parsed.hostname)) {
        return null;
    }

    const match = parsed.pathname.match(
        /\/file\/d\/([^/]+)/
    );

    return (
        parsed.searchParams.get("id") ||
        match?.[1] ||
        null
    );
}

// ==========================================
// 5. DOWNLOAD PDF FROM GOOGLE DRIVE
// ==========================================

async function downloadDrivePDF(fileId) {
    const downloadUrl =
        `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;

    const response = await fetch(downloadUrl, {
        redirect: "follow",
        signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
        throw new Error(
            `Google Drive download failed: HTTP ${response.status}`
        );
    }

    const buffer = Buffer.from(
        await response.arrayBuffer()
    );

    if (buffer.length === 0) {
        throw new Error("Downloaded PDF is empty");
    }

    if (buffer.length > MAX_PDF_SIZE) {
        throw new Error(
            "PDF exceeds maximum 10 MB size limit"
        );
    }

    if (buffer.subarray(0, 5).toString() !== "%PDF-") {
        throw new Error(
            "Invalid PDF. Set Google Drive sharing to Anyone with the link - Viewer."
        );
    }

    return buffer;
}

// ==========================================
// 6. VALIDATE QUESTIONS
// ==========================================

function validateQuestions(inputQuestions) {
    if (!Array.isArray(inputQuestions)) {
        throw new Error(
            "AI response does not contain a valid questions array"
        );
    }

    return inputQuestions.map((q, index) => {
        if (
            !q ||
            typeof q.question !== "string" ||
            !q.question.trim() ||
            !q.options ||
            typeof q.options !== "object"
        ) {
            throw new Error(
                `Question ${index + 1} has invalid question or options`
            );
        }

        const options = {
            A: String(q.options.A || "").trim(),
            B: String(q.options.B || "").trim(),
            C: String(q.options.C || "").trim(),
            D: String(q.options.D || "").trim(),
        };

        let correctAnswer = String(
            q.correctAnswer || ""
        ).trim().toUpperCase();

        if (!["A", "B", "C", "D"].includes(correctAnswer)) {
            correctAnswer = "";
        }

        const hasMissingOption =
            Object.values(options).some(option => !option);

        return {
            question: q.question.trim(),
            options,
            correctAnswer,

            explanation: String(
                q.explanation || ""
            ).trim(),

            needsReview:
                q.needsReview === true ||
                !correctAnswer ||
                hasMissingOption,
        };
    });
}

// ==========================================
// 7. ERROR DETECTION
// ==========================================

function getErrorDetails(error) {
    const message = String(
        error?.message || error || ""
    );

    const status =
        Number(error?.status || error?.code) || 0;

    const temporary =
        status === 503 ||
        status === 429 ||
        status === 500 ||
        status === 502 ||
        status === 504 ||
        /UNAVAILABLE|RESOURCE_EXHAUSTED|INTERNAL|high demand|overloaded/i.test(message);

    const modelUnavailable =
        status === 404 ||
        /NOT_FOUND|model.*not found|not supported/i.test(message);

    return {
        message,
        status,
        temporary,
        modelUnavailable,
    };
}

// ==========================================
// 8. SAFE GEMINI MODEL DISCOVERY
// ==========================================

async function discoverModels(apiKey) {
    const allowedModels = [
        PRIMARY_MODEL,
        "gemini-3.6-flash",
    ];

    console.log("Checking approved Gemini models...");

    try {
        const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
            {
                signal: AbortSignal.timeout(15000),
            }
        );

        if (!response.ok) {
            console.log(
                "Model discovery unavailable. Using approved fallback list."
            );

            return allowedModels.slice(0, MAX_MODELS);
        }

        const data = await response.json();

        const availableModels = Array.isArray(data.models)
            ? data.models
            : [];

        const selectedModels = allowedModels.filter(
            allowedName => {
                return availableModels.some(model => {
                    const name = String(model.name || "")
                        .replace(/^models\//, "");

                    const methods =
                        model.supportedGenerationMethods || [];

                    return (
                        name === allowedName &&
                        methods.includes("generateContent") &&
                        !/tts|audio|live|embedding|image/i.test(name)
                    );
                });
            }
        );

        if (selectedModels.length === 0) {
            console.log(
                "No approved models found in discovery. Using configured fallback list."
            );

            return allowedModels.slice(0, MAX_MODELS);
        }

        console.log(
            "Approved Gemini models:",
            selectedModels.join(", ")
        );

        return selectedModels.slice(0, MAX_MODELS);

    } catch (error) {
        console.error(
            "Model discovery failed:",
            error.message
        );

        // Discovery failure should not stop generation.
        return allowedModels.slice(0, MAX_MODELS);
    }
}

// ==========================================
// 9. GEMINI GENERATION WITH FALLBACK
// ==========================================

async function generateWithFallback(
    ai,
    prompt,
    pdfBuffer,
    models
) {
    let lastError = null;

    const pdfBase64 = pdfBuffer.toString("base64");

    const modelsToTry = models.slice(0, MAX_MODELS);

    for (const model of modelsToTry) {
        try {
            console.log(
                `Trying Gemini model: ${model}`
            );

            const response = await ai.models.generateContent({
                model,

                contents: [
                    {
                        role: "user",

                        parts: [
                            {
                                text: prompt,
                            },
                            {
                                inlineData: {
                                    mimeType: "application/pdf",
                                    data: pdfBase64,
                                },
                            },
                        ],
                    },
                ],

                config: {
                    responseMimeType: "application/json",
                    temperature: 0.1,
                },
            });

            if (!response || !response.text) {
                throw new Error(
                    "Gemini returned an empty response"
                );
            }

            console.log(
                `Gemini succeeded using ${model}`
            );

            return response;

        } catch (error) {
            lastError = error;

            const details = getErrorDetails(error);

            console.error(
                `Gemini model ${model} failed:`,
                details.message
            );

            if (
                details.temporary ||
                details.modelUnavailable
            ) {
                console.log(
                    `Switching to next Gemini model after ${model}...`
                );

                continue;
            }

            // Invalid request, authentication error,
            // or other non-temporary error.
            throw error;
        }
    }

    const details = getErrorDetails(lastError);

    const finalError = new Error(
        `All available Gemini models failed. Last error: ${details.message}`
    );

    finalError.status = details.status;
    finalError.temporary = details.temporary;

    throw finalError;
}

// ==========================================
// 10. EXTRACT JSON FROM GEMINI RESPONSE
// ==========================================

function parseGeminiJSON(responseText) {
    if (!responseText || typeof responseText !== "string") {
        throw new Error(
            "Gemini returned an empty response"
        );
    }

    let cleaned = responseText.trim();

    cleaned = cleaned
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "")
        .trim();

    try {
        return JSON.parse(cleaned);

    } catch {
        const start = cleaned.indexOf("{");
        const end = cleaned.lastIndexOf("}");

        if (
            start === -1 ||
            end === -1 ||
            end <= start
        ) {
            throw new Error(
                "Gemini returned invalid JSON"
            );
        }

        try {
            return JSON.parse(
                cleaned.substring(start, end + 1)
            );

        } catch {
            throw new Error(
                "Could not parse Gemini JSON response"
            );
        }
    }
}

// ==========================================
// 11. MAIN API HANDLER
// ==========================================

module.exports = async (req, res) => {
    let currentStep = "Request validation";

    if (req.method !== "POST") {
        return res.status(405).json({
            success: false,
            error: "POST method required",
        });
    }

    try {
        // ----------------------------------
        // STEP 1: ENVIRONMENT VALIDATION
        // ----------------------------------

        currentStep = "Environment validation";

        const geminiApiKey =
            process.env.GEMINI_API_KEY;

        const firebaseCredentials =
            process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;

        if (!geminiApiKey) {
            throw new Error(
                "Gemini API key missing. Check GEMINI_API_KEY in .env.local"
            );
        }

        if (!firebaseCredentials) {
            throw new Error(
                "Firebase credentials missing"
            );
        }

        console.log(
            "Environment variables loaded successfully"
        );

        // ----------------------------------
        // STEP 2: FIREBASE INITIALIZATION
        // ----------------------------------

        currentStep = "Firebase initialization";

        initializeFirebase();

        // ----------------------------------
        // STEP 3: ADMIN AUTHENTICATION
        // ----------------------------------

        currentStep = "Admin authentication";

        const authHeader =
            req.headers.authorization || "";

        const token = authHeader.startsWith("Bearer ")
            ? authHeader.substring(7)
            : "";

        if (!token) {
            return res.status(401).json({
                success: false,
                error: "Please login with the admin account first",
            });
        }

        let decoded;

        try {
            decoded = await getAuth().verifyIdToken(token);

        } catch {
            return res.status(401).json({
                success: false,
                error: "Invalid or expired login session. Please login again.",
            });
        }

        if (decoded.uid !== ADMIN_UID) {
            return res.status(403).json({
                success: false,
                error: "Admin access only",
            });
        }

        console.log(
            "Admin authentication successful"
        );

        // ----------------------------------
        // STEP 4: REQUEST VALIDATION
        // ----------------------------------

        currentStep = "Request data validation";

        const {
            driveUrl,
            subject = "Mathematics",
            studentClass,
        } = req.body || {};

        if (
            typeof driveUrl !== "string" ||
            !driveUrl.trim() ||
            typeof subject !== "string" ||
            !subject.trim() ||
            typeof studentClass !== "string" ||
            !studentClass.trim()
        ) {
            return res.status(400).json({
                success: false,
                error: "PDF link, subject and class are required",
            });
        }

        // ----------------------------------
        // STEP 5: DRIVE URL VALIDATION
        // ----------------------------------

        currentStep = "Google Drive URL validation";

        const fileId = extractDriveFileId(
            driveUrl.trim()
        );

        if (!fileId) {
            return res.status(400).json({
                success: false,
                error: "Invalid Google Drive PDF link",
            });
        }

        // ----------------------------------
        // STEP 6: DOWNLOAD PDF
        // ----------------------------------

        currentStep = "Google Drive PDF download";

        const pdfBuffer = await downloadDrivePDF(fileId);

        console.log(
            "PDF downloaded successfully:",
            pdfBuffer.length,
            "bytes"
        );

        // ----------------------------------
        // STEP 7: GEMINI INITIALIZATION
        // ----------------------------------

        currentStep = "Gemini initialization";

        const { GoogleGenAI } = await import("@google/genai");

        const ai = new GoogleGenAI({
            apiKey: geminiApiKey,
        });

        // ----------------------------------
        // STEP 8: DISCOVER AVAILABLE MODELS
        // ----------------------------------

        currentStep = "Gemini model discovery";

        const models = await discoverModels(
            geminiApiKey
        );

        if (!models.length) {
            throw new Error(
                "No Gemini models available for generation."
            );
        }

        // ----------------------------------
        // STEP 9: AI PROMPT
        // ----------------------------------

        currentStep = "Gemini prompt preparation";

        const prompt = `
You are an expert Mathematics teacher and MCQ examiner.

Read the supplied PDF carefully.

Subject: ${subject}
Student class: ${studentClass}

YOUR TASK:

1. Extract only MCQ questions actually present in the PDF.
2. Preserve original question wording.
3. Preserve mathematical expressions, equations, symbols and fractions.
4. Extract exactly four options A, B, C and D.
5. Independently solve each mathematics question.
6. Identify the correct option.
7. Provide a clear step-by-step explanation.
8. Set needsReview to true if the question, options or answer is unclear.
9. Never invent questions or options.
10. Never guess a correct answer.
11. If an answer cannot be confidently determined, use an empty correctAnswer.
12. Do not include questions that are not present in the PDF.
13. Do not invent missing options.

Return valid JSON only in this structure:

{
  "questions": [
    {
      "question": "Question text",
      "options": {
        "A": "Option A",
        "B": "Option B",
        "C": "Option C",
        "D": "Option D"
      },
      "correctAnswer": "A",
      "explanation": "Step-by-step solution",
      "needsReview": false
    }
  ]
}

If no readable MCQs are found, return:

{"questions":[]}

Do not use Markdown code fences.
Return JSON only.
`;

        // ----------------------------------
        // STEP 10: GENERATE QUESTIONS
        // ----------------------------------

        currentStep = "Gemini PDF processing";

        const response = await generateWithFallback(
            ai,
            prompt,
            pdfBuffer,
            models
        );

        // ----------------------------------
        // STEP 11: PARSE RESPONSE
        // ----------------------------------

        currentStep = "Gemini response parsing";

        const result = parseGeminiJSON(response.text);

        if (!Array.isArray(result.questions)) {
            throw new Error(
                "AI response is missing the questions array"
            );
        }

        // ----------------------------------
        // STEP 12: VALIDATE QUESTIONS
        // ----------------------------------

        currentStep = "Question validation";

        const questions = validateQuestions(
            result.questions
        );

        if (questions.length === 0) {
            return res.status(422).json({
                success: false,
                error: "No readable MCQ questions were found in this PDF.",
                totalQuestions: 0,
            });
        }

        console.log(
            "Questions extracted successfully:",
            questions.length
        );

        // ----------------------------------
        // STEP 13: RETURN QUESTIONS
        // ----------------------------------

        currentStep = "Response completed";

        return res.status(200).json({
            success: true,

            message:
                "Questions extracted successfully. Please verify every answer before publishing.",

            subject,

            studentClass,

            totalQuestions: questions.length,

            questions,
        });

    } catch (error) {
        console.error("--------------------------------");
        console.error("TEST EXTRACTION FAILED");
        console.error("Failed at step:", currentStep);
        console.error("Error:", error.message);
        console.error("--------------------------------");

        const details = getErrorDetails(error);

        const temporaryError =
            details.temporary || error.temporary === true;

        return res.status(
            temporaryError ? 503 : 500
        ).json({
            success: false,

            step: currentStep,

            error:
                error.message ||
                "Question extraction failed",

            retryable: temporaryError,
        });
    }
};
