// Vercel: /api/lines
import { handleLines } from "../lib/handler.mjs";

export const maxDuration = 60;

export async function GET() {
  return handleLines();
}
