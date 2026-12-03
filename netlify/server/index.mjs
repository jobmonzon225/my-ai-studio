import { GoogleGenAI } from "@google/genai";

// Image generation/editing goes through Netlify AI Gateway (no API key needed).
const ai = new GoogleGenAI({
  apiKey: process.env.NETLIFY_AI_GATEWAY_KEY,
  httpOptions: { baseUrl: process.env.NETLIFY_AI_GATEWAY_URL?.replace(/\/$/, "") },
});

const MODEL = "gemini-3.1-flash-image";
const MAX_FACE_REFS = 4;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024; // per image, base64-decoded
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function buildPrompt(mode, prompt) {
  const p = (prompt || "").trim().slice(0, 2000);
  if (mode === "face") {
    return (
      "Create a brand-new, high-quality photo of the same person shown in the reference photo(s). " +
      "Keep their face, facial features, skin tone and identity exactly the same so they are clearly recognizable. " +
      "Scene / style: " + (p || "a professional studio portrait with soft lighting") + "."
    );
  }
  return (
    "Edit this photo: " + (p || "enhance it - improve lighting, color and sharpness") + ". " +
    "Keep the people, faces and composition the same unless the instruction says otherwise."
  );
}

function validImages(images, max) {
  if (!Array.isArray(images) || images.length === 0 || images.length > max) return false;
  return images.every(
    (img) =>
      img &&
      typeof img.data === "string" &&
      ALLOWED_TYPES.has(img.mimeType) &&
      img.data.length * 0.75 <= MAX_IMAGE_BYTES
  );
}

async function generate(mode, prompt, images) {
  const parts = [
    ...images.map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data } })),
    { text: buildPrompt(mode, prompt) },
  ];
  const response = await ai.models.generateContent({
    model: MODEL,
    contents: [{ role: "user", parts }],
    config: { responseModalities: ["IMAGE", "TEXT"] },
  });

  let note = "";
  for (const part of response.candidates?.[0]?.content?.parts ?? []) {
    if (part.inlineData?.data) {
      return { image: `data:${part.inlineData.mimeType || "image/png"};base64,${part.inlineData.data}` };
    }
    if (part.text) note += part.text;
  }
  return { error: note.trim() || "The AI did not return an image. Try rewording your prompt." };
}

export default async (req) => {
  const url = new URL(req.url);
  if (url.pathname !== "/api/edit") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  if (req.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const mode = body?.mode === "face" ? "face" : "multi";
  const max = mode === "face" ? MAX_FACE_REFS : 1;
  if (!validImages(body?.images, max)) {
    return Response.json(
      { error: max === 1 ? "Send 1 JPEG/PNG/WebP image under 6 MB." : `Send 1-${max} JPEG/PNG/WebP images under 6 MB each.` },
      { status: 400 }
    );
  }

  // Image generation can take longer than the 20 s header timeout, so send
  // headers right away and write the JSON result when it's ready.
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(enc.encode(" "));
      let result;
      try {
        result = await generate(mode, body.prompt, body.images);
      } catch (err) {
        console.error("Image generation failed:", err);
        result = { error: "AI image service is busy - please try again." };
      }
      controller.enqueue(enc.encode(JSON.stringify(result)));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
};

export const config = { path: "/api/*" };
