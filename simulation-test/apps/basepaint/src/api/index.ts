import { db } from "bponder:api";
import schema from "bponder:schema";
import { client } from "bponder";
import { Hono } from "hono";

const app = new Hono();

app.use("/sql/*", client({ db, schema }));

export default app;
