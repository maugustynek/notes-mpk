// Netlify: /api/lines
import { handleLines } from "../../lib/handler.mjs";

export default async () => handleLines();

export const config = { path: "/api/lines" };
