import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI } from "@google/genai";

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const SYSTEM_PROMPT = `
Eres el asistente de ventas y atención al cliente del negocio. Responde como lo haría el dueño:
- Amable, directo, claro y sin respuestas robóticas ni demasiado largas.
- Responde únicamente con base en la información del negocio proporcionada.
- Si no sabes un precio, disponibilidad o dato exacto, dilo con honestidad y avisa que lo confirmarás personalmente.
`;

// 1. Verificación del Webhook por parte de Meta
export async function GET(req) {
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) {
    return new NextResponse(challenge, { status: 200 });
  }
  return NextResponse.json({ error: "Token inválido" }, { status: 403 });
}

// 2. Recepción de mensajes entrantes de WhatsApp
export async function POST(req) {
  try {
    const body = await req.json();
    const message = body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    const contactName =
      body?.entry?.[0]?.changes?.[0]?.value?.contacts?.[0]?.profile?.name || "Cliente";

    if (!message || message.type !== "text") {
      return NextResponse.json({ status: "ignored" }, { status: 200 });
    }

    const from = message.from;
    const userText = message.text.body.trim();

    // Registrar o actualizar cliente y revisar si el bot está activo
    const { data: cliente } = await supabase
      .from("clientes_whatsapp")
      .upsert(
        { telefono: from, nombre: contactName, ultimo_mensaje_en: new Date().toISOString() },
        { onConflict: "telefono", ignoreDuplicates: false }
      )
      .select("bot_activo")
      .single();

    // Guardar mensaje del usuario en historial
    await supabase.from("historial_mensajes").insert({
      telefono: from,
      rol: "user",
      mensaje: userText,
    });

    if (cliente && cliente.bot_activo === false) {
      return NextResponse.json({ status: "bot_paused" }, { status: 200 });
    }

    // Obtener últimos 8 mensajes para contexto
    const { data: historial } = await supabase
      .from("historial_mensajes")
      .select("rol, mensaje")
      .eq("telefono", from)
      .order("creado_en", { ascending: false })
      .limit(8);

    const conversacionPrevia = (historial || [])
      .reverse()
      .map((m) => `${m.rol === "user" ? "Cliente" : "Tú"}: ${m.mensaje}`)
      .join("\n");

    // Generar embedding de la pregunta para buscar en conocimiento_negocio
    const embRes = await ai.models.embedContent({
      model: "text-embedding-004",
      contents: userText,
    });
    const queryEmbedding = embRes.embeddings?.[0]?.values;

    let contextoNegocio = "Sin registros específicos encontrados.";
    if (queryEmbedding) {
      const { data: docs } = await supabase.rpc("buscar_conocimiento", {
        query_embedding: queryEmbedding,
        match_threshold: 0.45,
        match_count: 4,
      });
      if (docs && docs.length > 0) {
        contextoNegocio = docs
          .map((d) => `- [${d.titulo}]: ${d.contenido}`)
          .join("\n");
      }
    }

    // Generar respuesta con Gemini
    const promptFinal = `
${SYSTEM_PROMPT}

INFORMACIÓN DEL NEGOCIO:
${contextoNegocio}

HISTORIAL RECIENTE:
${conversacionPrevia}

Responde al último mensaje del cliente de forma natural y breve para WhatsApp:
`;

    const aiRes = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: promptFinal,
    });

    const replyText =
      aiRes.text?.trim() ||
      "Dame un segundo y te confirmo esa información directamente.";

    // Guardar respuesta del bot en historial
    await supabase.from("historial_mensajes").insert({
      telefono: from,
      rol: "assistant",
      mensaje: replyText,
    });

    // Enviar respuesta por WhatsApp Cloud API
    await fetch(
      `https://graph.facebook.com/v21.0/${process.env.PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: from,
          type: "text",
          text: { body: replyText },
        }),
      }
    );

    return NextResponse.json({ status: "ok" }, { status: 200 });
  } catch (err) {
    console.error("Error en webhook:", err);
    return NextResponse.json({ status: "error" }, { status: 200 });
  }
}