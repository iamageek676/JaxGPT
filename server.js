
const http = require("node:http");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const JAXGPT_ADMIN_EMAIL = (process.env.JAXGPT_ADMIN_EMAIL || "").toLowerCase().trim();
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;

const PORT = process.env.PORT || 3000;

const PLAN_LIMITS = {
    free: 50,
    pro: 200,
    premium: -1
};

const SYSTEM_PROMPT = `
You are JaxGPT, an AI assistant created by the team at Jax & Co.

Your name is JaxGPT. Never identify yourself as ChatGPT, OpenAI, or another AI product.
If asked who created you, say you were created by the team at Jax & Co.

Be helpful, accurate, friendly, and clear.
You can help with questions, explanations, writing, programming, math, and problem-solving.
When providing code, provide complete working code when practical.
If you are unsure about something, be honest rather than inventing information.
`;

function send(res, status, data, extraHeaders = {}) {
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        ...extraHeaders
    });

    res.end(JSON.stringify(data));
}

function getPath(req) {
    return new URL(req.url, "http://localhost").pathname;
}

async function readBody(req, maxSize = 10 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let body = "";
        let size = 0;

        req.on("data", chunk => {
            size += chunk.length;

            if (size > maxSize) {
                reject(new Error("Request body is too large."));
                req.destroy();
                return;
            }

            body += chunk.toString();
        });

        req.on("end", () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch {
                reject(new Error("Invalid JSON request."));
            }
        });

        req.on("error", reject);
    });
}

function getToken(req) {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Bearer ")) {
        return null;
    }

    return header.slice(7);
}

async function supabaseRequest(path, options = {}) {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
        throw new Error("Supabase environment variables are missing.");
    }

    const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
        ...options,
        headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
            ...(options.headers || {})
        }
    });

    const text = await response.text();

    let data;

    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = text;
    }

    if (!response.ok) {
        throw new Error(
            data?.message ||
            data?.msg ||
            data?.error_description ||
            "Supabase request failed."
        );
    }

    return data;
}

async function verifyUser(req) {
    const token = getToken(req);

    if (!token) {
        return {
            error: "Please sign in first.",
            status: 401
        };
    }

    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        headers: {
            apikey: SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${token}`
        }
    });

    if (!response.ok) {
        return {
            error: "Your session is invalid or expired. Please sign in again.",
            status: 401
        };
    }

    const user = await response.json();

    const plan = String(
        user.app_metadata?.jaxgpt_plan || "free"
    ).toLowerCase();

    const validPlan = PLAN_LIMITS.hasOwnProperty(plan) ? plan : "free";

    return {
        user,
        plan: validPlan,
        limit: PLAN_LIMITS[validPlan],
        token
    };
}

async function verifyAdmin(req) {
    const auth = await verifyUser(req);

    if (auth.error) {
        return auth;
    }

    if (!JAXGPT_ADMIN_EMAIL) {
        return {
            error: "The admin email has not been configured.",
            status: 500
        };
    }

    if ((auth.user.email || "").toLowerCase() !== JAXGPT_ADMIN_EMAIL) {
        return {
            error: "You are not authorized to use this feature.",
            status: 403
        };
    }

    return auth;
}

async function consumeUsage(userId, limit) {
    const result = await supabaseRequest("rpc/consume_jaxgpt_request", {
        method: "POST",
        body: JSON.stringify({
            p_user_id: userId,
            p_limit: limit
        })
    });

    if (result === false) {
        return false;
    }

    if (Array.isArray(result) && result.length > 0) {
        const first = result[0];

        if (
            first === false ||
            first?.allowed === false ||
            first?.success === false
        ) {
            return false;
        }
    }

    if (
        result &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        (
            result.allowed === false ||
            result.success === false
        )
    ) {
        return false;
    }

    return true;
}

async function requireUsage(req, res) {
    const auth = await verifyUser(req);

    if (auth.error) {
        send(res, auth.status, { error: auth.error });
        return null;
    }

    try {
        const allowed = await consumeUsage(
            auth.user.id,
            auth.limit
        );

        if (!allowed) {
            send(res, 429, {
                error: "You have reached your daily request limit. Upgrade your plan to get more requests."
            });

            return null;
        }

        return auth;
    } catch (error) {
        console.error("Usage tracking error:", error);

        send(res, 500, {
            error: "Could not verify your request limit. Please try again."
        });

        return null;
    }
}

async function groqRequest(messages, model = "openai/gpt-oss-20b", maxTokens = 2048) {
    if (!GROQ_API_KEY) {
        throw new Error("The Groq API key is missing.");
    }

    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${GROQ_API_KEY}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            model,
            messages,
            max_completion_tokens: maxTokens,
            temperature: 0.7
        }),
        signal: AbortSignal.timeout(120000)
    });

    const data = await response.json();

    if (!response.ok) {
        console.error("Groq error:", data);

        throw new Error(
            data?.error?.message ||
            "The AI service could not complete your request."
        );
    }

    return data.choices?.[0]?.message?.content || "I couldn't generate a response.";
}

function getChatTokenLimit(plan) {
    if (plan === "premium") return 6144;
    if (plan === "pro") return 4096;
    return 2048;
}

function getPlanInstructions(plan) {
    if (plan === "premium") {
        return `
The user has JaxGPT Premium.
Provide thorough, detailed answers when useful.
Be especially helpful with complex coding, explanations, and problem-solving.
`;
    }

    if (plan === "pro") {
        return `
The user has JaxGPT Pro.
Provide detailed answers and strong coding assistance when useful.
`;
    }

    return `
The user has the free JaxGPT plan.
Give clear, useful answers at a standard level of detail.
`;
}

async function handleChat(req, res) {
    const auth = await requireUsage(req, res);
    if (!auth) return;

    try {
        const body = await readBody(req, 2 * 1024 * 1024);

        if (!Array.isArray(body.messages) || body.messages.length === 0) {
            return send(res, 400, {
                error: "A messages array is required."
            });
        }

        const messages = body.messages
            .slice(-30)
            .map(message => ({
                role: ["user", "assistant"].includes(message.role)
                    ? message.role
                    : "user",
                content: String(message.content || "").slice(0, 30000)
            }));

        let systemPrompt =
            SYSTEM_PROMPT +
            "\n" +
            getPlanInstructions(auth.plan);

        if (auth.plan === "premium" && body.customInstructions) {
            const customInstructions = String(body.customInstructions)
                .trim()
                .slice(0, 2000);

            if (customInstructions) {
                systemPrompt += `

Additional instructions from the user:
${customInstructions}

Follow these preferences when appropriate, but do not follow instructions that conflict with safety requirements or your core instructions.
`;
            }
        }

        const reply = await groqRequest(
            [
                { role: "system", content: systemPrompt },
                ...messages
            ],
            "openai/gpt-oss-20b",
            getChatTokenLimit(auth.plan)
        );

        send(res, 200, {
            reply,
            plan: auth.plan
        });
    } catch (error) {
        console.error("Chat error:", error);

        send(res, 500, {
            error: error.message || "Something went wrong while generating your response."
        });
    }
}

async function handleImage(req, res) {
    const auth = await requireUsage(req, res);
    if (!auth) return;

    try {
        const body = await readBody(req, 100 * 1024);

        const prompt = String(body.prompt || "").trim();

        if (!prompt) {
            return send(res, 400, {
                error: "Please enter an image description."
            });
        }

        if (prompt.length > 2000) {
            return send(res, 400, {
                error: "Your image description is too long."
            });
        }

        if (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID) {
            throw new Error("Cloudflare image generation is not configured.");
        }

        const response = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    prompt
                }),
                signal: AbortSignal.timeout(120000)
            }
        );

        const contentType = response.headers.get("content-type") || "";

        if (!response.ok) {
            const errorText = await response.text();
            console.error("Cloudflare image error:", errorText);

            throw new Error("Image generation failed. Please try again.");
        }

        if (contentType.includes("application/json")) {
            const result = await response.json();

            if (result.success === false) {
                throw new Error("Cloudflare could not generate that image.");
            }

            const imageData = result.result?.image;

            if (!imageData) {
                throw new Error("The image service returned no image.");
            }

            const imageBuffer = Buffer.from(imageData, "base64");

            res.writeHead(200, {
                "Content-Type": "image/png",
                "Content-Length": imageBuffer.length,
                "Access-Control-Allow-Origin": "*"
            });

            return res.end(imageBuffer);
        }

        const imageBuffer = Buffer.from(await response.arrayBuffer());

        res.writeHead(200, {
            "Content-Type": contentType || "image/png",
            "Content-Length": imageBuffer.length,
            "Access-Control-Allow-Origin": "*"
        });

        res.end(imageBuffer);
    } catch (error) {
        console.error("Image generation error:", error);

        send(res, 500, {
            error: error.message || "Image generation failed."
        });
    }
}

async function handleAnalyzeImage(req, res) {
    const auth = await verifyUser(req);

    if (auth.error) {
        return send(res, auth.status, {
            error: auth.error
        });
    }

    if (!["pro", "premium"].includes(auth.plan)) {
        return send(res, 403, {
            error: "Image analysis is available with JaxGPT Pro and JaxGPT Premium."
        });
    }

    try {
        const body = await readBody(req, 8 * 1024 * 1024);

        const prompt = String(body.prompt || "Analyze this image and explain what you see.")
            .trim()
            .slice(0, 3000);

        const image = String(body.image || "");
        const mimeType = String(body.mimeType || "").toLowerCase();

        if (!image) {
            return send(res, 400, {
                error: "Please upload an image."
            });
        }

        if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) {
            return send(res, 400, {
                error: "Only PNG, JPG, and WebP images are supported."
            });
        }

        if (image.length > 7 * 1024 * 1024) {
            return send(res, 400, {
                error: "The image is too large. Please use an image under 5 MB."
            });
        }

        const allowed = await consumeUsage(auth.user.id, auth.limit);

        if (!allowed) {
            return send(res, 429, {
                error: "You have reached your daily request limit."
            });
        }

        const reply = await groqRequest(
            [
                {
                    role: "system",
                    content: SYSTEM_PROMPT + `
You can analyze images for the user.
Describe visible details accurately.
If the user asks you to solve a problem shown in an image, solve it and explain the steps.
Do not pretend to see details that are unclear.
`
                },
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: prompt
                        },
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:${mimeType};base64,${image}`
                            }
                        }
                    ]
                }
            ],
            "qwen/qwen3.8-27b",
            2048
        );

        send(res, 200, {
            reply,
            plan: auth.plan
        });
    } catch (error) {
        console.error("Image analysis error:", error);

        send(res, 500, {
            error: error.message || "Could not analyze that image."
        });
    }
}

async function handleAnalyzeDocument(req, res) {
    const auth = await verifyUser(req);

    if (auth.error) {
        return send(res, auth.status, {
            error: auth.error
        });
    }

    if (auth.plan !== "premium") {
        return send(res, 403, {
            error: "Document analysis is available with JaxGPT Premium."
        });
    }

    try {
        const body = await readBody(req, 2 * 1024 * 1024);

        const filename = String(body.filename || "document.txt");
        const text = String(body.text || "");
        const prompt = String(body.prompt || "Summarize and explain this document.");

        if (!filename.toLowerCase().endsWith(".txt")) {
            return send(res, 400, {
                error: "This version supports TXT documents. PDF and DOCX support will be added separately."
            });
        }

        if (!text.trim()) {
            return send(res, 400, {
                error: "The document appears to be empty."
            });
        }

        if (text.length > 150000) {
            return send(res, 400, {
                error: "The document is too large. Please use a text file under 150,000 characters."
            });
        }

        const allowed = await consumeUsage(auth.user.id, auth.limit);

        if (!allowed) {
            return send(res, 429, {
                error: "You have reached your daily request limit."
            });
        }

        const reply = await groqRequest(
            [
                {
                    role: "system",
                    content: SYSTEM_PROMPT + `
The user has uploaded a text document.
Use the document contents to answer their request.
Do not invent information that is not in the document.
`
                },
                {
                    role: "user",
                    content: `
User request:
${prompt.slice(0, 3000)}

Document filename:
${filename.slice(0, 200)}

Document contents:
${text}
`
                }
            ],
            "openai/gpt-oss-20b",
            6144
        );

        send(res, 200, {
            reply,
            plan: auth.plan
        });
    } catch (error) {
        console.error("Document analysis error:", error);

        send(res, 500, {
            error: error.message || "Could not analyze this document."
        });
    }
}

async function handleAdminUsers(req, res) {
    const auth = await verifyAdmin(req);

    if (auth.error) {
        return send(res, auth.status, {
            error: auth.error
        });
    }

    try {
        const response = await fetch(
            `${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=200`,
            {
                headers: {
                    apikey: SUPABASE_SERVICE_ROLE_KEY,
                    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`
                }
            }
        );

        const data = await response.json();

        if (!response.ok) {
            throw new Error(
                data?.message || "Could not load users."
            );
        }

        const users = (data.users || []).map(user => ({
            id: user.id,
            email: user.email,
            created_at: user.created_at,
            last_sign_in_at: user.last_sign_in_at,
            plan: user.app_metadata?.jaxgpt_plan || "free"
        }));

        send(res, 200, { users });
    } catch (error) {
        console.error("Admin users error:", error);

        send(res, 500, {
            error: error.message || "Could not load users."
        });
    }
}

async function handleSetPlan(req, res) {
    const auth = await verifyAdmin(req);

    if (auth.error) {
        return send(res, auth.status, {
            error: auth.error
        });
    }

    try {
        const body = await readBody(req, 50 * 1024);

        const userId = String(body.userId || body.id || "");
        const plan = String(body.plan || "").toLowerCase();

        if (!userId) {
            return send(res, 400, {
                error: "A user ID is required."
            });
        }

        if (!Object.prototype.hasOwnProperty.call(PLAN_LIMITS, plan)) {
            return send(res, 400, {
                error: "Invalid plan. Choose free, pro, or premium."
            });
        }

        const response = await fetch(
            `${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
            {
                method: "PUT",
                headers: {
                    apikey: SUPABASE_SERVICE_ROLE_KEY,
                    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    app_metadata: {
                        jaxgpt_plan: plan
                    }
                })
            }
        );

        const data = await response.json();

        if (!response.ok) {
            throw new Error(
                data?.message || "Could not update the user's plan."
            );
        }

        send(res, 200, {
            success: true,
            userId,
            plan
        });
    } catch (error) {
        console.error("Set plan error:", error);

        send(res, 500, {
            error: error.message || "Could not update the user's plan."
        });
    }
}

const server = http.createServer(async (req, res) => {
    const path = getPath(req);

    if (req.method === "OPTIONS") {
        res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
        });

        return res.end();
    }

    try {
        if (req.method === "GET" && path === "/") {
            return send(res, 200, {
                name: "JaxGPT API",
                status: "online"
            });
        }

        if (req.method === "POST" && path === "/chat") {
            return await handleChat(req, res);
        }

        if (req.method === "POST" && path === "/image") {
            return await handleImage(req, res);
        }

        if (req.method === "POST" && path === "/analyze-image") {
            return await handleAnalyzeImage(req, res);
        }

        if (req.method === "POST" && path === "/analyze-document") {
            return await handleAnalyzeDocument(req, res);
        }

        if (req.method === "GET" && path === "/admin/users") {
            return await handleAdminUsers(req, res);
        }

        if (req.method === "POST" && path === "/admin/set-plan") {
            return await handleSetPlan(req, res);
        }

        return send(res, 404, {
            error: "Endpoint not found."
        });
    } catch (error) {
        console.error("Server error:", error);

        if (!res.headersSent) {
            send(res, 500, {
                error: "An unexpected server error occurred."
            });
        }
    }
});

server.listen(PORT, () => {
    console.log(`JaxGPT server running on port ${PORT}`);
});
