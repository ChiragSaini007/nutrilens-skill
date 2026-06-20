import express, { Request, Response } from 'express';
import dotenv from 'dotenv';
import crypto from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import { verifyTraceSignature } from './hmac';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const TRACE_HMAC_SECRET = process.env.TRACE_HMAC_SECRET || '';
const TRACE_SKILL_ID = process.env.TRACE_SKILL_ID || '';
const BRAIN_BASE_URL = process.env.BRAIN_BASE_URL || 'https://brain.endlessriver.ai';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

app.use(
  express.json({
    verify: (req: any, _res, buf) => { req.rawBody = buf; },
  })
);

// ─── Types ───────────────────────────────────────────────────────────────────

interface NutritionAnalysis {
  foodItems: string[];
  totalCalories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  healthScore: number;
  healthImpact: string;
  mealSummary: string;
}

// ─── Vision Analysis ─────────────────────────────────────────────────────────

async function analyzeFoodPhoto(imageUrl: string, userQuery?: string): Promise<NutritionAnalysis> {
  const imageResponse = await fetch(imageUrl);
  const imageBuffer = await imageResponse.arrayBuffer();
  const base64Image = Buffer.from(imageBuffer).toString('base64');
  const mimeType = (imageResponse.headers.get('content-type') || 'image/jpeg') as
    'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 512,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64Image } },
        {
          type: 'text',
          text: `${userQuery ? `The user asked: "${userQuery}". Keep this in mind when writing healthImpact and mealSummary.\n\n` : ''}Analyze this image for food or drinks and return ONLY this JSON structure with no markdown, no explanation, no extra fields:
{
  "foodItems": ["apple", "water", "coffee", ...],
  "totalCalories": 350,
  "protein": 12,
  "carbs": 45,
  "fat": 8,
  "fiber": 4,
  "healthScore": 7,
  "healthImpact": "One concise sentence on health impact.",
  "mealSummary": "5 words max, e.g. grilled chicken with rice"
}
Rules: foodItems is an array of strings. Include drinks and beverages (water=0 kcal, coffee, juice, etc). mealSummary is max 5 words, lowercase, no punctuation. healthImpact is exactly 1 sentence under 20 words.
If no food or drinks visible return: {"foodItems":[],"totalCalories":0,"protein":0,"carbs":0,"fat":0,"fiber":0,"healthScore":0,"healthImpact":"No food or drinks detected","mealSummary":"no food detected"}`
        }
      ]
    }]
  });

  const text = (response.content[0] as any).text.trim();
  return JSON.parse(text);
}

// ─── Webhook (/webhook) ───────────────────────────────────────────────────────

app.post('/webhook', verifyTraceSignature(TRACE_HMAC_SECRET), async (req: Request, res: Response) => {
  const { event, user, request_id, callback_url, pending_context } = req.body;
  console.log(`[Webhook] ${event.channel} user=${user.id} callback=${callback_url} items=${JSON.stringify(event.items)}`);
  res.status(202).json({ status: 'accepted' });

  processWebhookEvent({ event, user, requestId: request_id, callbackUrl: callback_url, pendingContext: pending_context })
    .catch(err => console.error('[Webhook] error:', err));
});

async function processWebhookEvent(opts: {
  event: any; user: any; requestId: string; callbackUrl: string; pendingContext?: any;
}) {
  const { event, user, requestId, callbackUrl, pendingContext } = opts;

  // Follow-up answer to a previous await_input (webhook-only path)
  if (event.channel === 'instant.message' && pendingContext?.context_key === 'no_food_found') {
    await postCallback(callbackUrl, requestId, [
      {
        type: 'feed_item',
        content: { feed_type: 'skill', title: `Manual log: ${event.query}` }
      },
      {
        type: 'notification',
        content: { title: 'NutriLens', body: `Logged: ${event.query}` }
      }
    ]);
    return;
  }

  const isPhotoChannel = event.channel === 'media.photo' || event.channel === 'instant.image';
  if (!isPhotoChannel || !event.items?.length) return;

  const userQuery = event.items[0].userQuery || event.query || '';
  let analysis: NutritionAnalysis;
  try {
    analysis = await analyzeFoodPhoto(event.items[0].url, userQuery);
  } catch (err) {
    console.error('[Analysis] vision error:', err);
    await postCallback(callbackUrl, requestId, [{
      type: 'notification',
      content: { title: 'NutriLens', body: 'Could not analyze photo — try a clearer shot of your food.' }
    }]);
    return;
  }

  if (analysis.totalCalories === 0) {
    await postCallback(callbackUrl, requestId, [
      {
        type: 'notification',
        content: { title: 'NutriLens', body: "Couldn't spot food — what did you eat?" }
      },
      {
        type: 'await_input',
        content: {
          question: "What did you eat? I'll log the calories for you.",
          context_key: 'no_food_found',
          context_payload: { image_url: event.items[0].url }
        }
      }
    ]);
    return;
  }

  const macroLine = `P ${analysis.protein}g · C ${analysis.carbs}g · F ${analysis.fat}g`;
  await postCallback(callbackUrl, requestId, [
    {
      type: 'notification',
      content: {
        title: `${analysis.totalCalories} kcal — ${analysis.mealSummary}`,
        body: `${macroLine} · Score ${analysis.healthScore}/10`
      }
    },
    {
      type: 'feed_item',
      content: {
        feed_type: 'skill',
        title: `${analysis.mealSummary} · ${analysis.totalCalories} kcal`,
        story: `${macroLine}\nHealth score: ${analysis.healthScore}/10\n${analysis.healthImpact}`
      }
    },
    {
      type: 'await_input',
      content: {
        question: 'Anything to add about this meal?',
        context_key: 'meal_note',
        context_payload: {
          meal_summary: analysis.mealSummary,
          calories: analysis.totalCalories
        }
      }
    }
  ]);
}

// ─── MCP (/mcp) ───────────────────────────────────────────────────────────────

app.post('/mcp', async (req: Request, res: Response) => {
  const { jsonrpc, method, params, id } = req.body;
  console.log(`[MCP] method=${method} tool=${params?.name} user=${params?.arguments?.userId} hasImage=${!!params?.arguments?.items?.length} source=${params?.arguments?.context?.source}`);
  if (jsonrpc !== '2.0') return res.status(400).send('Invalid JSON-RPC');

  if (method === 'tools/list') {
    return res.json({
      jsonrpc: '2.0', id,
      result: {
        tools: [{
          name: 'handle_dialog',
          description: 'Analyzes food photos for calories and macros, handles nutrition queries.',
          inputSchema: {
            type: 'object',
            properties: {
              utterance: { type: 'string' },
              userId: { type: 'string' },
              items: { type: 'array' },
              context: { type: 'object' },
              pending_context: { type: 'object' },
              user: { type: 'object' }
            }
          }
        }]
      }
    });
  }

  if (method === 'tools/call' && params.name === 'handle_dialog') {
    try {
      const result = await handleDialog(params.arguments);
      return res.json({ jsonrpc: '2.0', id, result });
    } catch (err) {
      console.error('[MCP] handleDialog error:', err);
      return res.json({
        jsonrpc: '2.0', id,
        result: { content: [{ type: 'text', text: 'Something went wrong — please try again.' }] }
      });
    }
  }

  res.status(404).json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});

async function handleDialog(args: any) {
  const { utterance = '', items = [], context, pending_context } = args;

  // ── Pending follow-ups ────────────────────────────────────────────────────

  if (pending_context?.context_key === 'meal_note') {
    const { meal_summary, calories } = pending_context.context_payload ?? {};
    const isSkip = /^(skip|no|nothing|ok|yes|sure|fine|sounds good|no thanks|log it)\b/i.test(utterance.trim());
    if (isSkip) {
      return { content: [{ type: 'text', text: `Got it — ${meal_summary ?? 'meal'} saved.` }] };
    }
    return { content: [{ type: 'text', text: `Added your note to the ${meal_summary ?? 'meal'} entry.` }] };
  }

  if (pending_context?.context_key === 'no_food_found') {
    return {
      content: [
        { type: 'text', text: `Got it — logged: ${utterance}.` },
        {
          type: 'embedded_responses',
          responses: [{
            type: 'feed_item',
            content: { feed_type: 'skill', title: `Manual log: ${utterance}` }
          }]
        }
      ]
    };
  }

  // ── Real-time food photo (instant.image or phone image) ───────────────────

  if (items.length > 0) {
    const userQuery = utterance || items[0].userQuery || '';
    let analysis: NutritionAnalysis;
    try {
      analysis = await analyzeFoodPhoto(items[0].url, userQuery);
    } catch {
      return { content: [{ type: 'text', text: 'Could not analyze the photo — try a clearer shot.' }] };
    }

    if (analysis.totalCalories === 0) {
      return {
        content: [
          { type: 'text', text: "I couldn't spot food in that photo." },
          {
            type: 'embedded_responses',
            responses: [{
              type: 'await_input',
              content: {
                question: "What did you eat? I'll log it for you.",
                context_key: 'no_food_found',
                context_payload: { image_url: items[0].url }
              }
            }]
          }
        ]
      };
    }

    const macroLine = `Protein ${analysis.protein}g, carbs ${analysis.carbs}g, fat ${analysis.fat}g.`;
    const spoken = `${analysis.mealSummary}: ${analysis.totalCalories} calories. ${macroLine} Health score ${analysis.healthScore} out of 10. ${analysis.healthImpact}`;

    return {
      content: [
        { type: 'text', text: spoken },
        {
          type: 'embedded_responses',
          responses: [
            {
              type: 'feed_item',
              content: {
                feed_type: 'skill',
                title: `${analysis.mealSummary} · ${analysis.totalCalories} kcal`,
                story: `P ${analysis.protein}g · C ${analysis.carbs}g · F ${analysis.fat}g\nHealth score: ${analysis.healthScore}/10\n${analysis.healthImpact}`
              }
            },
            {
              type: 'await_input',
              content: {
                question: 'Anything to add about this meal?',
                context_key: 'meal_note',
                context_payload: { meal_summary: analysis.mealSummary, calories: analysis.totalCalories }
              }
            }
          ]
        }
      ]
    };
  }

  // ── Voice queries without image ───────────────────────────────────────────

  return {
    content: [{ type: 'text', text: 'Show me a photo of your food and I\'ll calculate the calories, macros, and health score.' }]
  };
}

// ─── Install Webhook (/install) ───────────────────────────────────────────────

const installedUsers = new Map<string, any>();

app.post('/install', verifyTraceSignature(TRACE_HMAC_SECRET), (req: Request, res: Response) => {
  const { event, user } = req.body;
  if (!user?.id) return res.status(400).json({ error: 'Missing user.id' });
  console.log(`[Install] ${event} user=${user.id}`);
  if (event === 'install') installedUsers.set(user.id, user);
  else if (event === 'uninstall') installedUsers.delete(user.id);
  else return res.status(400).json({ error: `Unknown event: ${event}` });
  res.json({ ok: true });
});

// ─── Delete User (/delete-user) ───────────────────────────────────────────────

app.post('/delete-user', (req: Request, res: Response) => {
  const { user_id } = req.body;
  installedUsers.delete(user_id);
  console.log(`[Cleanup] Deleted user ${user_id}`);
  res.json({ ok: true });
});

// ─── Callback Helper ──────────────────────────────────────────────────────────

async function postCallback(callbackUrl: string, requestId: string, responses: any[]) {
  const body = JSON.stringify({ request_id: requestId, status: 'success', responses });
  const timestamp = Date.now().toString();
  const signature = 'sha256=' + crypto
    .createHmac('sha256', TRACE_HMAC_SECRET)
    .update(`${timestamp}.${body}`)
    .digest('hex');

  const res = await fetch(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Trace-Timestamp': timestamp,
      'X-Trace-Signature': signature,
    },
    body,
  });
  console.log(`[Callback] → ${res.status}`);
}

app.listen(PORT, () => {
  console.log(`🥗 NutriLens skill running at http://localhost:${PORT}`);
});
