import { db } from "bponder:api";
import schema from "bponder:schema";
import { client, graphql } from "bponder";
import { Hono } from "hono";

const app = new Hono();

app.use("/sql/*", client({ db, schema }));

app.use("/", graphql({ db, schema }));
app.use("/graphql", graphql({ db, schema }));

export default app;
