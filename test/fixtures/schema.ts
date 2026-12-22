import { z } from "zod";

export default z.object({
  name: z.string().describe("The company's name"),
  employees: z.number().int().nullable().describe("Headcount, if known"),
  hq: z.object({ city: z.string(), country: z.string() }),
  tags: z.array(z.string()),
});
