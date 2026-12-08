
const http = require("node:http");

const API_KEY = process.env.GROQ_API_KEY;
const POLLINATIONS_API_KEY = process.env.POLLINATIONS_API_KEY;
const PORT = process.env.PORT || 10000;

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

function sendJson(res, status, data) {
    res.writeHead(status, {
        "Content-Type": "application/json"
    });

    res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
    }

    // IMAGE GENERATION
    if (req.method === "POST" && req.url === "/image") {
        if (!POLLINATIONS_API_KEY) {
            return sendJson(res, 500, {
                error: "POLLINATIONS_API_KEY is missing from Render."
            });
        }

        try {
            const body = await readBody(req, 10000);
            const prompt = body.prompt;

            if (typeof prompt !== "string" || !prompt.trim()) {
                throw new Error("Please provide an image description.");
            }

            if (prompt.length > 1500) {
                throw new Error("Image description is too long.");
            }

            const imageUrl =
                "https://gen.pollinations.ai/image/" +
                encodeURIComponent(prompt.trim()) +
                "?model=black-forest-labs/flux.1-schnell&width=1024&height=1024";

            const imageResponse = await fetch(imageUrl, {
                method: "GET",
                headers: {
                    "Authorization": `Bearer ${POLLINATIONS_API_KEY}`
                },
                signal: AbortSignal.timeout(120000)
            });

            if (!imageResponse.ok) {
                const errorText = await imageResponse.text();

                throw new Error(
                    "Pollinations error (" +
                    imageResponse.status +
                    "): " +
                    errorText.slice(0, 500)
                );
            }

            const contentType =
                imageResponse.headers.get("content-type") || "";

            if (!contentType.startsWith("image/")) {
                throw new Error("The image service returned an invalid file.");
            }

            const imageBuffer = Buffer.from(
                await imageResponse.arrayBuffer()
            );

            res.writeHead(200, {
                "Content-Type": contentType,
                "Content-Length": imageBuffer.length,
                "Content-Disposition": "inline; filename=\"jaxgpt-image.png\"",
                "Cache-Control": "no-store"
            });

            return res.end(imageBuffer);

        } catch (error) {
            console.error("Image generation error:", error);

            return sendJson(res, 500, {
                error: error.message || "Image generation failed."
            });
        }
    }

    // NORMAL AI CHAT
    if (req.method !== "POST" || req.url !== "/chat") {
        return sendJson(res, 404, {
            error: "Not found."
        });
    }

    if (!API_KEY) {
        return sendJson(res, 500, {
            error: "GROQ_API_KEY is missing."
        });
    }

    try {
        const body = await readBody(req);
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
                    "Authorization": `Bearer ${API_KEY}`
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
                                "Help with coding, gaming, technology, school and everyday questions. " +
                                "You can help users write code and explain programming."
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

        return sendJson(res, 200, { reply });

    } catch (error) {
        console.error("Chat error:", error);

        return sendJson(res, 500, {
            error: error.message || "Server error."
        });
    }
});

server.listen(PORT, "0.0.0.0", () => {
    console.log("JaxGPT is running!");
});
