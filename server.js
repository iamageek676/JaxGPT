
const http = require("node:http");

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;

const PORT = process.env.PORT || 10000;

const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
    }

    function sendJson(status, data) {
        res.writeHead(status, {
            "Content-Type": "application/json"
        });
        res.end(JSON.stringify(data));
    }

    async function readBody(maxSize = 100000) {
        let body = "";

        for await (const chunk of req) {
            body += chunk;

            if (body.length > maxSize) {
                throw new Error("Request too large.");
            }
        }

        return JSON.parse(body);
    }

    try {

        // =====================================
        // IMAGE GENERATION WITH CLOUDFLARE
        // =====================================

        if (req.method === "POST" && req.url === "/image") {

            if (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID) {
                return sendJson(500, {
                    error: "Cloudflare API token or Account ID is missing from Render."
                });
            }

            const body = await readBody(10000);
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
                    "Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    prompt: prompt.trim()
                }),
                signal: AbortSignal.timeout(120000)
            });

            const contentType =
                response.headers.get("content-type") || "";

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
                } catch (ignored) {}

                return sendJson(response.status, {
                    error: errorMessage
                });
            }

            let imageBuffer;
            let imageType = "image/png";

            // Some API responses return the image directly.
            if (contentType.startsWith("image/")) {

                const arrayBuffer = await response.arrayBuffer();
                imageBuffer = Buffer.from(arrayBuffer);
                imageType = contentType.split(";")[0];

            } else {

                // Other responses return base64 inside JSON.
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

                if (
                    typeof base64Image !== "string" ||
                    !base64Image
                ) {
                    throw new Error(
                        "Cloudflare did not return an image."
                    );
                }

                imageBuffer = Buffer.from(base64Image, "base64");
            }

            if (!imageBuffer || imageBuffer.length === 0) {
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

        // =====================================
        // NORMAL AI CHAT WITH GROQ
        // =====================================

        if (req.method !== "POST" || req.url !== "/chat") {
            return sendJson(404, {
                error: "Not found"
            });
        }

        if (!GROQ_API_KEY) {
            return sendJson(500, {
                error: "GROQ_API_KEY is missing from Render."
            });
        }

        const body = await readBody(100000);
        const messages = body.messages;

        if (!Array.isArray(messages) || !messages.length) {
            throw new Error("No messages provided.");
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

        const response = await fetch(
            "https://api.groq.com/openai/v1/chat/completions",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${GROQ_API_KEY}`
                },
                body: JSON.stringify({
                    model: "openai/gpt-oss-20b",
                    messages: [
                        {
                            role: "system",
                            content:
                                "Your name is JaxGPT. You were created by the amazing team at Jax & Co. " +
                                "If anyone asks who made you, who created you, or who developed you, " +
                                "always say: I was made by the amazing team at Jax & Co! " +
                                "Never claim that OpenAI made you. " +
                                "You are a friendly, intelligent and helpful AI assistant. " +
                                "Answer questions clearly and accurately. " +
                                "Help with coding, gaming, technology, school and everyday questions."
                        },
                        ...validMessages
                    ],
                    max_completion_tokens: 2048,
                    temperature: 0.7
                })
            }
        );

        const result = await response.json();

        if (!response.ok) {
            throw new Error(
                result.error?.message || "Groq API error."
            );
        }

        const reply = result.choices?.[0]?.message?.content;

        if (!reply) {
            throw new Error("No AI response received.");
        }

        return sendJson(200, {
            reply
        });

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
