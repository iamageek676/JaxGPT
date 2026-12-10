
const http = require("node:http");

const API_KEY = process.env.GROQ_API_KEY;
const PORT = process.env.PORT || 10000;

const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
    }

    if (req.method !== "POST" || req.url !== "/chat") {
        res.writeHead(404);
        return res.end("Not found");
    }

    if (!API_KEY) {
        res.writeHead(500, {
            "Content-Type": "application/json"
        });
        return res.end(JSON.stringify({
            error: "GROQ_API_KEY is missing."
        }));
    }

    try {
        let body = "";

        for await (const chunk of req) {
            body += chunk;

            if (body.length > 100000) {
                throw new Error("Request too large.");
            }
        }

        const { messages } = JSON.parse(body);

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

        res.writeHead(200, {
            "Content-Type": "application/json"
        });

        res.end(JSON.stringify({ reply }));

    } catch (error) {
        console.error(error);

        res.writeHead(500, {
            "Content-Type": "application/json"
        });

        res.end(JSON.stringify({
            error: error.message || "Server error."
        }));
    }
});

server.listen(PORT, "0.0.0.0", () => {
    console.log("JaxGPT is running!");
});
