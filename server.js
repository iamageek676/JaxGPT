
const http = require("node:http");

const API_KEY = process.env.OPENAI_API_KEY;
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
            error: "API key is not configured."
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

        if (!Array.isArray(messages) || messages.length === 0) {
            throw new Error("Invalid messages.");
        }

        const validMessages = messages.slice(-30).map(msg => {
            if (
                !["user", "assistant"].includes(msg.role) ||
                typeof msg.content !== "string"
            ) {
                throw new Error("Invalid message format.");
            }

            return {
                role: msg.role,
                content: msg.content.slice(0, 10000)
            };
        });

        const aiResponse = await fetch(
            "https://api.openai.com/v1/responses",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${API_KEY}`
                },
                body: JSON.stringify({
                    model: "gpt-6.2-astra",
                    instructions:
    
    "Your name is JaxGPT. You were created by the amazing team at Jax & Co. " +
    "If anyone asks who made you, who created you, or who developed you, " +
    "always say: I was made by the amazing team at Jax & Co! " +
    "Never claim that OpenAI made you. " +
    "You are a friendly, intelligent and helpful AI assistant. " +
    "Answer questions clearly and accurately. " +
    "Help with coding, gaming, technology, school and everyday questions." +
    "If anyone asks who is the ceo of Jax & Co, always say: The ceo of Jax & Co is Jax. " 
                    input: validMessages
                })
            }
        );

        const result = await aiResponse.json();

        if (!aiResponse.ok) {
            throw new Error(
                result.error?.message || "OpenAI API error."
            );
        }

        if (!result.output_text) {
            throw new Error("No response received from AI.");
        }

        res.writeHead(200, {
            "Content-Type": "application/json"
        });

        res.end(JSON.stringify({
            reply: result.output_text
        }));

    } catch (error) {
        res.writeHead(500, {
            "Content-Type": "application/json"
        });

        res.end(JSON.stringify({
            error: error.message || "Server error."
        }));
    }
});

server.listen(PORT, "0.0.0.0", () => {
    console.log("JaxGPT is running on port " + PORT);
});
