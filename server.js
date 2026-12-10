
const http = require("node:http");

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const JAXGPT_ADMIN_EMAIL = process.env.JAXGPT_ADMIN_EMAIL;

const PORT = process.env.PORT || 10000;

const PLAN_LIMITS = {
    free: 50,
    pro: 200,
    premium: -1
};

async function supabaseAuthRequest(path, options = {}) {
    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
        throw new Error("Supabase configuration is missing from Render.");
    }

    const response = await fetch(`${SUPABASE_URL}/auth/v1${path}`, {
        ...options,
        headers: {
            apikey: SUPABASE_SECRET_KEY,
            "Content-Type": "application/json",
            ...(options.headers || {})
        }
    });

    const text = await response.text();
    let data = {};

    try {
        data = text ? JSON.parse(text) : {};
    } catch {}

    if (!response.ok) {
        throw new Error(
            data.msg ||
            data.message ||
            data.error_description ||
            data.error ||
            "Supabase request failed."
        );
    }

    return data;
}

async function verifyUser(req) {
    const authorization = req.headers.authorization || "";
    const token = authorization.startsWith("Bearer ")
        ? authorization.slice(7)
        : "";

    if (!token) {
        return {
            error: "Please sign in to use JaxGPT.",
            status: 401
        };
    }

    const user = await supabaseAuthRequest("/user", {
        headers: {
            Authorization: `Bearer ${token}`
        }
    });

    if (!user.id) {
        return {
            error: "Your session is invalid. Please sign in again.",
            status: 401
        };
    }

    const plan = PLAN_LIMITS[user.app_metadata?.jaxgpt_plan]
        ? user.app_metadata.jaxgpt_plan
        : user.app_metadata?.jaxgpt_plan === "premium"
            ? "premium"
            : user.app_metadata?.jaxgpt_plan === "pro"
                ? "pro"
                : "free";

    return {
        user,
        plan,
        limit: PLAN_LIMITS[plan]
    };
}

async function verifyAdmin(req) {
    const auth = await verifyUser(req);

    if (auth.error) return auth;

    if (!JAXGPT_ADMIN_EMAIL) {
        return {
            error: "Admin email is not configured in Render.",
            status: 500
        };
    }

    if (
        !auth.user.email ||
        auth.user.email.toLowerCase() !== JAXGPT_ADMIN_EMAIL.toLowerCase()
    ) {
        return {
            error: "You are not authorized to use the admin panel.",
            status: 403
        };
    }

    return auth;
}

async function getAllUsers() {
    const users = [];

    for (let page = 1; page <= 100; page++) {
        const result = await supabaseAuthRequest(
            `/admin/users?page=${page}&per_page=100`
        );

        const batch = result.users || [];
        users.push(...batch);

        if (batch.length < 100) break;
    }

    return users;
}

async function consumeUsage(userId, limit) {
    const response = await fetch(
        `${SUPABASE_URL}/rest/v1/rpc/consume_jaxgpt_request`,
        {
            method: "POST",
            headers: {
                apikey: SUPABASE_SECRET_KEY,
                Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                p_user_id: userId,
                p_limit: limit
            })
        }
    );

    const result = await response.json();

    if (!response.ok) {
        console.error("Usage tracker error:", result);
        throw new Error("Could not check your daily usage. Please try again.");
    }

    const usage = Array.isArray(result) ? result[0] : result;

    if (!usage || typeof usage.allowed !== "boolean") {
        throw new Error("The usage tracker returned an invalid response.");
    }

    return usage;
}

async function requireUsage(req, sendJson) {
    const auth = await verifyUser(req);

    if (auth.error) {
        sendJson(auth.status, { error: auth.error });
        return null;
    }

    const usage = await consumeUsage(auth.user.id, auth.limit);

    if (!usage.allowed) {
        sendJson(429, {
            error: `You've reached your daily limit of ${auth.limit} requests. Your limit resets at midnight UTC.`,
            plan: auth.plan,
            used: usage.used,
            remaining: 0
        });
        return null;
    }

    return {
        ...auth,
        usage
    };
}

async function readBody(req, maxSize = 100000) {
    let body = "";

    for await (const chunk of req) {
        body += chunk;

        if (body.length > maxSize) {
            throw new Error("Request too large.");
        }
    }

    return JSON.parse(body);
}

async function groqRequest(messages, model = "openai/gpt-oss-20b") {
    if (!GROQ_API_KEY) {
        throw new Error("GROQ_API_KEY is missing from Render.");
    }

    const response = await fetch(
        "https://api.groq.com/openai/v1/chat/completions",
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${GROQ_API_KEY}`
            },
            body: JSON.stringify({
                model,
                messages,
                max_completion_tokens: 2048,
                temperature: 0.7
            })
        }
    );

    const result = await response.json();

    if (!response.ok) {
        throw new Error(
            result.error?.message || "The AI provider returned an error."
        );
    }

    const reply = result.choices?.[0]?.message?.content;

    if (!reply) {
        throw new Error("No AI response received.");
    }

    return reply;
}

const SYSTEM_PROMPT =
    "Your name is JaxGPT. You were created by the amazing team at Jax & Co. " +
    "If anyone asks who made you, who created you, or who developed you, " +
    "always say: I was made by the amazing team at Jax & Co! " +
    "Never claim that OpenAI made you. " +
    "You are a friendly, intelligent and helpful AI assistant. " +
    "Answer questions clearly and accurately. " +
    "Help with coding, gaming, technology, school and everyday questions.";

const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, apikey"
    );

    if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
    }

    function sendJson(status, data) {
        res.writeHead(status, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store"
        });

        res.end(JSON.stringify(data));
    }

    try {
        // ADMIN: LIST USERS

        if (req.method === "GET" && req.url === "/admin/users") {
            const auth = await verifyAdmin(req);

            if (auth.error) {
                return sendJson(auth.status, { error: auth.error });
            }

            const users = await getAllUsers();

            return sendJson(200, {
                users: users.map(user => ({
                    id: user.id,
                    email: user.email,
                    plan: user.app_metadata?.jaxgpt_plan || "free",
                    created_at: user.created_at
                }))
            });
        }

        // ADMIN: CHANGE MEMBERSHIP

        if (req.method === "POST" && req.url === "/admin/set-plan") {
            const auth = await verifyAdmin(req);

            if (auth.error) {
                return sendJson(auth.status, { error: auth.error });
            }

            const body = await readBody(req, 10000);

            const email = typeof body.email === "string"
                ? body.email.trim().toLowerCase()
                : "";

            const plan = body.plan;

            if (!email || email.length > 254 || !email.includes("@")) {
                return sendJson(400, {
                    error: "Enter a valid email address."
                });
            }

            if (!["free", "pro", "premium"].includes(plan)) {
                return sendJson(400, {
                    error: "Choose Free, Pro, or Premium."
                });
            }

            const users = await getAllUsers();

            const targetUser = users.find(
                user => user.email?.toLowerCase() === email
            );

            if (!targetUser) {
                return sendJson(404, {
                    error: "No registered JaxGPT account was found with that email."
                });
            }

            const existingMetadata = targetUser.app_metadata || {};

            const updatedUser = await supabaseAuthRequest(
                `/admin/users/${targetUser.id}`,
                {
                    method: "PUT",
                    body: JSON.stringify({
                        app_metadata: {
                            ...existingMetadata,
                            jaxgpt_plan: plan
                        }
                    })
                }
            );

            return sendJson(200, {
                success: true,
                message: `Membership updated to ${plan.toUpperCase()}.`,
                user: {
                    email: updatedUser.email,
                    plan: updatedUser.app_metadata?.jaxgpt_plan || plan
                }
            });
        }

        // IMAGE GENERATION

        if (req.method === "POST" && req.url === "/image") {
            const auth = await requireUsage(req, sendJson);
            if (!auth) return;

            if (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID) {
                return sendJson(500, {
                    error: "Cloudflare API configuration is missing from Render."
                });
            }

            const body = await readBody(req, 10000);
            const prompt = body.prompt;

            if (
                typeof prompt !== "string" ||
                !prompt.trim() ||
                prompt.length > 2048
            ) {
                return sendJson(400, {
                    error: "Please provide an image description under 2048 characters."
                });
            }

            const model = "@cf/black-forest-labs/flux-1-schnell";

            const cloudflareUrl =
                `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`;

            const response = await fetch(cloudflareUrl, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    prompt: prompt.trim()
                }),
                signal: AbortSignal.timeout(120000)
            });

            const contentType = response.headers.get("content-type") || "";

            if (!response.ok) {
                const errorText = await response.text();
                console.error("Cloudflare error:", errorText);

                let errorMessage = "Cloudflare image generation failed.";

                try {
                    const errorData = JSON.parse(errorText);
                    errorMessage =
                        errorData.errors?.[0]?.message ||
                        errorData.error ||
                        errorMessage;
                } catch {}

                return sendJson(response.status, { error: errorMessage });
            }

            let imageBuffer;
            let imageType = "image/png";

            if (contentType.startsWith("image/")) {
                imageBuffer = Buffer.from(await response.arrayBuffer());
                imageType = contentType.split(";")[0];
            } else {
                const result = await response.json();

                const base64Image =
                    result.result?.image ||
                    result.image ||
                    (typeof result.result === "string"
                        ? result.result
                        : null);

                if (!result.success && result.success !== undefined) {
                    throw new Error(
                        result.errors?.[0]?.message ||
                        "Cloudflare could not generate the image."
                    );
                }

                if (typeof base64Image !== "string" || !base64Image) {
                    throw new Error("Cloudflare did not return an image.");
                }

                imageBuffer = Buffer.from(base64Image, "base64");
            }

            if (!imageBuffer?.length) {
                throw new Error("The generated image was empty.");
            }

            res.writeHead(200, {
                "Content-Type": imageType,
                "Content-Length": imageBuffer.length,
                "Content-Disposition": 'inline; filename="jaxgpt-image.png"',
                "Cache-Control": "no-store"
            });

            return res.end(imageBuffer);
        }

        // PREMIUM IMAGE ANALYSIS

        if (req.method === "POST" && req.url === "/analyze-image") {
            const auth = await verifyUser(req);

            if (auth.error) {
                return sendJson(auth.status, { error: auth.error });
            }

            if (auth.plan !== "premium") {
                return sendJson(403, {
                    error: "Image analysis is available with JaxGPT Premium."
                });
            }

            const body = await readBody(req, 8 * 1024 * 1024);

            const prompt = typeof body.prompt === "string"
                ? body.prompt.trim()
                : "Analyze this image and help me understand it.";

            const image = body.image;
            const mimeType = body.mimeType;

            if (
                typeof image !== "string" ||
                !["image/png", "image/jpeg", "image/webp"].includes(mimeType)
            ) {
                return sendJson(400, {
                    error: "Upload a PNG, JPEG, or WebP image."
                });
            }

            if (image.length > 7 * 1024 * 1024) {
                return sendJson(413, {
                    error: "Your image is too large. Please use an image under 5 MB."
                });
            }

            const authWithUsage = await consumeUsage(
                auth.user.id,
                auth.limit
            );

            if (!authWithUsage.allowed) {
                return sendJson(429, {
                    error: "You've reached your daily request limit."
                });
            }

            const reply = await groqRequest([
                {
                    role: "system",
                    content: SYSTEM_PROMPT
                },
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: prompt || "Analyze this image and help me understand it."
                        },
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:${mimeType};base64,${image}`
                            }
                        }
                    ]
                }
            ], "qwen/qwen3.8-27b");

            return sendJson(200, {
                reply,
                plan: auth.plan,
                used: authWithUsage.used,
                remaining: authWithUsage.remaining
            });
        }

        // NORMAL AI CHAT

        if (req.method === "POST" && req.url === "/chat") {
            const auth = await requireUsage(req, sendJson);
            if (!auth) return;

            const body = await readBody(req, 100000);
            const messages = body.messages;

            if (!Array.isArray(messages) || !messages.length) {
                return sendJson(400, {
                    error: "No messages provided."
                });
            }

            const validMessages = messages.slice(-30).map(msg => {
                if (
                    !["user", "assistant"].includes(msg.role) ||
                    typeof msg.content !== "string"
                ) {
                    throw new Error("Invalid message.");
                }

                return {
                    role: msg.role,
                    content: msg.content.slice(0, 10000)
                };
            });

            const reply = await groqRequest([
                {
                    role: "system",
                    content: SYSTEM_PROMPT
                },
                ...validMessages
            ]);

            return sendJson(200, {
                reply,
                plan: auth.plan,
                used: auth.usage.used,
                remaining: auth.usage.remaining
            });
        }

        return sendJson(404, { error: "Not found." });

    } catch (error) {
        console.error(error);

        return sendJson(500, {
            error: error.message || "Server error."
        });
    }
});

server.listen(PORT, "0.0.0.0", () => {
    console.log("JaxGPT is running!");
});
