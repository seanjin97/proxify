import express, { type Express, type Request, type Response } from "express";
import { log } from "node:console";
import * as z from "zod";
import {
  executeRealmAction,
  loadConfiguredRealms,
} from "#service";

const ServerEnvironmentSchema = z.object({
  REALMS_CONFIG_FILE: z.string().min(1).optional(),
});

const environment = ServerEnvironmentSchema.parse(process.env);
const app: Express = express();
app.use(express.json());

app.get("/health", (_req: Request, res: Response) => {
  res.sendStatus(200);
});

loadConfiguredRealms(environment.REALMS_CONFIG_FILE, process.env);

app.post("/:realm/action", async (req: Request, res: Response) => {
  const result = await executeRealmAction(req.params.realm, req.body);

  if (result.kind === "json") {
    res.status(result.status).json(result.body);
    return;
  }

  if (result.contentType) {
    res.set("content-type", result.contentType);
  }

  res.status(result.status).send(result.body);
});

app.listen(3000, "127.0.0.1", () => {
  log("Server started at http://127.0.0.1:3000");
});
