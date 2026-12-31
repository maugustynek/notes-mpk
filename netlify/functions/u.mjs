// Netlify: /api/u — konta w Netlify Blobs (logika w lib/accounts.mjs).
import { getStore } from "@netlify/blobs";
import { createApi } from "../../lib/accounts.mjs";
export { createApi, mergeData } from "../../lib/accounts.mjs";

// Połączenie z magazynem tworzymy przy każdym wywołaniu: Netlify wydaje do niego przepustkę
// ważną tylko w ramach jednego wywołania funkcji (inaczej pojawia się błąd "Token expired").
export default async (req) => createApi(getStore({ name: "notes-mpk-users", consistency: "strong" }))(req);

export const config = { path: "/api/u" };
