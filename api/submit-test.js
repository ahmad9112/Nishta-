
// api/submit-test.js

const path = require("path");

require("dotenv").config({
    path: path.resolve(process.cwd(), ".env.local")
});

const {
    initializeApp,
    cert,
    getApps
} = require("firebase-admin/app");

const {
    getAuth
} = require("firebase-admin/auth");

const {
    getFirestore,
    Timestamp
} = require("firebase-admin/firestore");

const ADMIN_UID = "NsPNRUp7uBekM2c6u4RIFFPCF6I2";

// ==========================================
// FIREBASE INITIALIZATION
// ==========================================

function initializeFirebase() {
    if (getApps().length > 0) return;

    const encoded = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;

    if (!encoded) {
        throw new Error("Firebase credentials missing.");
    }

    const serviceAccount = JSON.parse(
        Buffer.from(encoded.trim(), "base64").toString("utf8")
    );

    initializeApp({
        credential: cert(serviceAccount)
    });

    console.log("Firebase initialized successfully.");
}

// ==========================================
// ANSWER VALIDATION
// ==========================================

function cleanAnswers(input, allowedIds) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new Error("Invalid answers submitted.");
    }

    const answers = {};

    for (const questionId of allowedIds) {
        const value = input[questionId];

        if (
            value === null ||
            value === undefined ||
            value === ""
        ) {
            answers[questionId] = null;
            continue;
        }

        const selected = Number(value);

        if (
            !Number.isInteger(selected) ||
            selected < 0 ||
            selected > 3
        ) {
            throw new Error("Invalid option selected.");
        }

        answers[questionId] = selected;
    }

    return answers;
}

// ==========================================
// MAIN API
// ==========================================

module.exports = async (req, res) => {

    if (req.method !== "POST") {
        return res.status(405).json({
            success: false,
            error: "POST method required."
        });
    }

    try {

        // ----------------------------------
        // 1. INITIALIZE FIREBASE
        // ----------------------------------

        initializeFirebase();

        const db = getFirestore();

        // ----------------------------------
        // 2. VERIFY LOGIN
        // ----------------------------------

        const authHeader = req.headers.authorization || "";

        const token = authHeader.startsWith("Bearer ")
            ? authHeader.substring(7)
            : "";

        if (!token) {
            return res.status(401).json({
                success: false,
                error: "Please login first."
            });
        }

        let decoded;

        try {
            decoded = await getAuth().verifyIdToken(token);
        } catch {
            return res.status(401).json({
                success: false,
                error: "Your login session expired. Please login again."
            });
        }

        if (decoded.uid === ADMIN_UID) {
            return res.status(403).json({
                success: false,
                error: "Student account required."
            });
        }

        // ----------------------------------
        // 3. REQUEST DATA
        // ----------------------------------

        const {
            action,
            testId,
            attemptId,
            answers: submittedAnswers
        } = req.body || {};

        // ==================================
        // ACTION 1: START TEST
        // ==================================

        if (action === "start") {

            if (!testId || typeof testId !== "string") {
                return res.status(400).json({
                    success: false,
                    error: "Test ID is required."
                });
            }

            const studentRef = db
                .collection("students")
                .doc(decoded.uid);

            const testRef = db
                .collection("tests")
                .doc(testId);

            const [studentSnap, testSnap] = await Promise.all([
                studentRef.get(),
                testRef.get()
            ]);

            if (!studentSnap.exists) {
                return res.status(404).json({
                    success: false,
                    error: "Student profile not found."
                });
            }

            if (!testSnap.exists) {
                return res.status(404).json({
                    success: false,
                    error: "Test not found."
                });
            }

            const student = studentSnap.data();
            const test = testSnap.data();

            if (test.published !== true) {
                return res.status(403).json({
                    success: false,
                    error: "This test is not published."
                });
            }

            if (student.studentClass !== test.studentClass) {
                return res.status(403).json({
                    success: false,
                    error: "This test is not available for your class."
                });
            }

            // Fetch published test questions
            const questionSnap = await db
                .collection("testQuestions")
                .where("testId", "==", testId)
                .get();

            if (questionSnap.empty) {
                return res.status(422).json({
                    success: false,
                    error: "No questions found in this test."
                });
            }

            const questionDocs = questionSnap.docs.sort(
                (a, b) => {
                    return (a.data().order || 0) -
                        (b.data().order || 0);
                }
            );

            const questions = questionDocs.map(doc => {
                const data = doc.data();

                if (
                    !data.question ||
                    !Array.isArray(data.options) ||
                    data.options.length !== 4
                ) {
                    throw new Error(
                        "Invalid question found. Contact administrator."
                    );
                }

                // Never send answer keys to the student.
                return {
                    id: doc.id,
                    question: data.question,
                    options: data.options,
                    order: data.order || 0
                };
            });

            const durationMinutes = Math.min(
                300,
                Math.max(1, Number(test.durationMinutes) || 60)
            );

            const startedAt = Timestamp.now();

            const expiresAt = Timestamp.fromMillis(
                startedAt.toMillis() +
                durationMinutes * 60 * 1000
            );

            // Create student attempt
            const attemptRef = db
                .collection("testAttempts")
                .doc();

            await attemptRef.set({
                uid: decoded.uid,
                testId,
                testTitle: test.title || "Mathematics Test",
                studentClass: student.studentClass,
                questionIds: questions.map(q => q.id),
                startedAt,
                expiresAt,
                status: "in-progress",
                createdAt: Timestamp.now()
            });

            return res.status(200).json({
                success: true,
                attemptId: attemptRef.id,
                expiresAt: expiresAt.toMillis(),

                test: {
                    title: test.title || "Mathematics Test",
                    studentClass: test.studentClass,
                    durationMinutes,
                    totalMarks: Number(test.totalMarks) || 0
                },

                questions
            });
        }

        // ==================================
        // ACTION 2: SUBMIT TEST
        // ==================================

        if (action === "submit") {

            if (!attemptId || typeof attemptId !== "string") {
                return res.status(400).json({
                    success: false,
                    error: "Attempt ID is required."
                });
            }

            const attemptRef = db
                .collection("testAttempts")
                .doc(attemptId);

            const attemptSnap = await attemptRef.get();

            if (!attemptSnap.exists) {
                return res.status(404).json({
                    success: false,
                    error: "Test attempt not found."
                });
            }

            const attempt = attemptSnap.data();

            if (attempt.uid !== decoded.uid) {
                return res.status(403).json({
                    success: false,
                    error: "This attempt does not belong to you."
                });
            }

            if (attempt.status !== "in-progress") {
                return res.status(409).json({
                    success: false,
                    error: "This test has already been submitted."
                });
            }

            // Server-side timer validation
            const now = Date.now();
            const expiry = attempt.expiresAt.toMillis();

            // 30-second network delay allowance
            if (now > expiry + 30000) {
                return res.status(410).json({
                    success: false,
                    error: "Test submission time has expired."
                });
            }

            const questionIds = attempt.questionIds || [];

            if (!questionIds.length) {
                throw new Error("No questions found for this attempt.");
            }

            const answers = cleanAnswers(
                submittedAnswers,
                questionIds
            );

            // Fetch questions and private answer keys
            const questionRefs = questionIds.map(id =>
                db.collection("testQuestions").doc(id)
            );

            const keyRefs = questionIds.map(id =>
                db.collection("testAnswerKeys").doc(id)
            );

            const [questionSnaps, keySnaps, testSnap] =
                await Promise.all([
                    db.getAll(...questionRefs),
                    db.getAll(...keyRefs),
                    db.collection("tests").doc(attempt.testId).get()
                ]);

            if (!testSnap.exists) {
                throw new Error("Original test not found.");
            }

            const test = testSnap.data();

            const totalMarks = Number(test.totalMarks) || 0;
            const questionCount = questionIds.length;
            const marksPerQuestion = totalMarks / questionCount;

            let correct = 0;
            let wrong = 0;
            let unattempted = 0;

            const review = [];

            for (let i = 0; i < questionIds.length; i++) {

                const questionDoc = questionSnaps[i];
                const keyDoc = keySnaps[i];

                if (!questionDoc.exists || !keyDoc.exists) {
                    throw new Error(
                        "Question or answer key is missing. Contact administrator."
                    );
                }

                const question = questionDoc.data();
                const key = keyDoc.data();

                const selected = answers[questionIds[i]] ?? null;

                const correctOption = Number(key.correctOption);

                if (
                    !Number.isInteger(correctOption) ||
                    correctOption < 0 ||
                    correctOption > 3
                ) {
                    throw new Error(
                        "Invalid answer key. Contact administrator."
                    );
                }

                let status = "unattempted";

                if (selected === null) {
                    unattempted++;
                } else if (selected === correctOption) {
                    correct++;
                    status = "correct";
                } else {
                    wrong++;
                    status = "wrong";
                }

                review.push({
                    questionId: questionIds[i],
                    question: question.question,
                    options: question.options,
                    selectedOption: selected,
                    correctOption,
                    status,
                    explanation: key.explanation || ""
                });
            }

            const score = Number(
                (correct * marksPerQuestion).toFixed(2)
            );

            const result = {
                testId: attempt.testId,
                testTitle: attempt.testTitle,
                totalQuestions: questionCount,
                totalMarks,
                score,
                correct,
                wrong,
                unattempted,

                percentage: totalMarks > 0
                    ? Number(
                        (score / totalMarks * 100).toFixed(2)
                    )
                    : 0,

                submittedAt: new Date().toISOString(),
                review
            };

            // Save result to Firestore
            await attemptRef.update({
                status: "submitted",
                answers,
                result,
                submittedAt: Timestamp.now(),
                score,
                correct,
                wrong,
                unattempted
            });

            return res.status(200).json({
                success: true,
                message: "Test submitted successfully.",
                result
            });
        }

        // ==================================
        // ACTION 3: GET SAVED RESULT
        // ==================================

        if (action === "result") {

            if (!attemptId || typeof attemptId !== "string") {
                return res.status(400).json({
                    success: false,
                    error: "Attempt ID is required."
                });
            }

            const attemptSnap = await db
                .collection("testAttempts")
                .doc(attemptId)
                .get();

            if (!attemptSnap.exists) {
                return res.status(404).json({
                    success: false,
                    error: "Result not found."
                });
            }

            const attempt = attemptSnap.data();

            if (attempt.uid !== decoded.uid) {
                return res.status(403).json({
                    success: false,
                    error: "You cannot access this result."
                });
            }

            if (
                attempt.status !== "submitted" ||
                !attempt.result
            ) {
                return res.status(409).json({
                    success: false,
                    error: "Test has not been submitted yet."
                });
            }

            return res.status(200).json({
                success: true,
                result: attempt.result
            });
        }

        // ==================================
        // INVALID ACTION
        // ==================================

        return res.status(400).json({
            success: false,
            error: "Invalid action. Use start, submit or result."
        });

    } catch (error) {

        console.error("Submit test API error:", error);

        return res.status(500).json({
            success: false,
            error: error.message || "Unable to process test."
        });
    }
};
