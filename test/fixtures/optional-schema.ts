import { z } from "zod";

export const schema = z.object({
  name: z.string(),
  nickname: z.string().optional(),
});
