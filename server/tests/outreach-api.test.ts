import request from "supertest";
import { describe, expect, it } from "vitest";
import { createGatewayServer } from "../src/server.js";

const API_KEY = "test-api-key";
const root = { "x-api-key": API_KEY };
const CSV = [
  "title,categoryName,address,phone,website,totalScore",
  "Raj Sweets,Sweet shop,Boring Road,+91 98765 43210,rajsweets.in,4.5",
  "Cafe Blue,Cafe,Kankarbagh,098765 43211,,4.1",
  "No Phone,Cafe,x,,,3",
].join("\n");

describe("outreach API", () => {
  it("uploads a CSV, shows what will be called, and returns the results as CSV", async () => {
    const { httpServer: http } = createGatewayServer({ apiKey: API_KEY });

    const preview = await request(http).post("/v1/outreach/preview?city=Patna").set(root).set("content-type", "text/csv").send(CSV).expect(200);
    expect(preview.body).toMatchObject({ valid: 2, skipped: 1, withWebsite: 1, mapping: { name: "title", phone: "phone", website: "website", category: "categoryName" } });

    await request(http).post("/v1/outreach/campaigns?city=Patna").set(root).set("content-type", "text/csv").send(CSV).expect(400);
    const created = await request(http)
      .post("/v1/outreach/campaigns?name=Patna%20shops&city=Patna&startHour=9&endHour=20&days=1,2,3&maxAttempts=2")
      .set(root).set("content-type", "text/csv").send(CSV).expect(201);
    const campaign = created.body.campaign;
    expect(campaign).toMatchObject({ name: "Patna shops", city: "Patna", status: "draft", settings: { startHour: 9, endHour: 20, days: [1, 2, 3], maxAttempts: 2 } });
    expect(campaign.counts).toMatchObject({ total: 2, queued: 2 });

    const leads = (await request(http).get(`/v1/outreach/campaigns/${campaign.id}/leads`).set(root).expect(200)).body;
    expect(leads.total).toBe(2);
    expect(leads.leads[0]).toMatchObject({ name: "Raj Sweets", phone: "+919876543210", website: "https://rajsweets.in", city: "Patna", extra: { totalScore: "4.5" } });

    const overview = (await request(http).get("/v1/outreach/overview").set(root).expect(200)).body;
    expect(overview.campaigns).toHaveLength(1);
    expect(overview.site.url).toBe("https://devsarun.io");

    const csv = await request(http).get(`/v1/outreach/campaigns/${campaign.id}/export.csv`).set(root).expect(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text.startsWith("\uFEFFName,Phone,City")).toBe(true);
    expect(csv.text).toContain("Raj Sweets");
    expect(csv.text).toContain("totalScore");

    await request(http).post("/v1/outreach/dnc").set(root).send({ phone: "98765 43211" }).expect(201);
    const again = await request(http).post("/v1/outreach/preview").set(root).set("content-type", "text/csv").send(CSV).expect(200);
    expect(again.body.valid).toBe(1);

    await request(http).delete(`/v1/outreach/campaigns/${campaign.id}`).set(root).expect(204);
    await request(http).get(`/v1/outreach/campaigns/${campaign.id}`).set(root).expect(404);
  });

  it("needs an AI key before it starts calling, and needs sign-in", async () => {
    const without = createGatewayServer({ apiKey: API_KEY }).httpServer;
    const created = await request(without).post("/v1/outreach/campaigns?name=A").set(root).set("content-type", "text/csv").send(CSV).expect(201);
    const id = created.body.campaign.id;
    const refused = await request(without).post(`/v1/outreach/campaigns/${id}/start`).set(root).expect(409);
    expect(refused.body.error.code).toBe("AI_NOT_SET");
    await request(without).get("/v1/outreach/overview").expect(401);

    const withAi = createGatewayServer({ apiKey: API_KEY, geminiApiKey: "test-key" }).httpServer;
    const c2 = await request(withAi).post("/v1/outreach/campaigns?name=B").set(root).set("content-type", "text/csv").send(CSV).expect(201);
    const started = await request(withAi).post(`/v1/outreach/campaigns/${c2.body.campaign.id}/start`).set(root).expect(200);
    expect(started.body.campaign.status).toBe("running");
    expect(started.body.warning).toContain("No phone is online");
    const paused = await request(withAi).post(`/v1/outreach/campaigns/${c2.body.campaign.id}/pause`).set(root).expect(200);
    expect(paused.body.campaign.status).toBe("paused");
  });

  it("rejects a file without a phone column", async () => {
    const { httpServer: http } = createGatewayServer({ apiKey: API_KEY });
    const r = await request(http).post("/v1/outreach/preview").set(root).set("content-type", "text/csv").send("name,city\nA,Patna").expect(400);
    expect(r.body.error.code).toBe("BAD_CSV");
  });
});
