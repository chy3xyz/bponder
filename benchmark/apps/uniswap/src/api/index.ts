import { db } from "bponder:api";
import schema from "bponder:schema";
import { graphql } from "bponder";
import { Hono } from "hono";

const app = new Hono();

app.use("/", graphql({ db, schema }));

export default app;
