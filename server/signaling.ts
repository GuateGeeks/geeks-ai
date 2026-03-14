import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { WebSocket } from "ws";
import { SessionStore } from "./session-state.ts";

type StoredModelArtifacts = import("./session-state.ts").StoredModelArtifacts;

const PORT = parseInt(process.env.PORT ?? "8080", 10);
const MAX_JSON_BODY_BYTES = 52 * 1024 * 1024;
const MAX_SAMPLE_BYTES = 2 * 1024 * 1024;

type Role = "trainer" | "contributor";

interface SignalMessage {
  type: string;
  roomId?: string;
  sessionId?: string;
  from: string;
  to?: string;
  payload?: Record<string, unknown>;
}

interface ConnectedClient {
  ws: WebSocket;
  clientId: string;
  sessionId: string;
  role: Role;
  displayName: string;
  participantId?: string;
}

const ROOT_DIR = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(ROOT_DIR, "public");
const clients = new Map<string, ConnectedClient>();
const sessions = new SessionStore();

function json(res: ServerResponse, statusCode: number, body: unknown) {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function badRequest(res: ServerResponse, message: string) {
  json(res, 400, { error: message });
}

function send(client: ConnectedClient, message: SignalMessage) {
  if (client.ws.readyState !== 1) {
    return;
  }
  client.ws.send(JSON.stringify(message));
}

function getSessionId(msg: SignalMessage) {
  return (msg.sessionId ?? msg.roomId ?? "").trim();
}

function broadcastSession(
  sessionId: string,
  message: SignalMessage,
  excludeClientId?: string,
) {
  for (const client of clients.values()) {
    if (client.sessionId !== sessionId) {
      continue;
    }
    if (excludeClientId && excludeClientId === client.clientId) {
      continue;
    }
    send(client, message);
  }
}

function emitSessionUpdate(sessionId: string) {
  const snapshot = sessions.getSnapshot(sessionId);
  if (!snapshot) {
    return;
  }

  broadcastSession(sessionId, {
    type: "SESSION_UPDATE",
    sessionId,
    from: "server",
    payload: snapshot as unknown as Record<string, unknown>,
  });
}

function sanitizeId(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

function parseRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf-8"));
    });

    req.on("error", reject);
  });
}

function contentTypeFor(filePath: string) {
  const extension = extname(filePath);
  if (extension === ".html") return "text/html; charset=utf-8";
  if (extension === ".css") return "text/css; charset=utf-8";
  if (extension === ".js") return "text/javascript; charset=utf-8";
  if (extension === ".json") return "application/json; charset=utf-8";
  if (extension === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

async function serveStatic(res: ServerResponse, pathname: string) {
  const safePath = normalize(pathname).replace(/^\.\.(\/|\\|$)/, "");
  const relativePath = safePath === "/" ? "/index.html" : safePath;
  const absolutePath = join(PUBLIC_DIR, relativePath);
  if (!absolutePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const bytes = await readFile(absolutePath);
    res.writeHead(200, {
      "content-type": contentTypeFor(absolutePath),
      "cache-control": "no-store",
    });
    res.end(bytes);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

function modelUrls(sessionId: string, version: number) {
  const base = `/api/sessions/${sessionId}/model`;
  return {
    modelUrl: `${base}/model.json?v=${version}`,
    metadataUrl: `${base}/metadata.json?v=${version}`,
    weightsUrl: `${base}/weights.bin?v=${version}`,
  };
}

const httpServer = createServer();

httpServer.on("request", async (req, res) => {
  const requestUrl = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const pathname = requestUrl.pathname;

  if (pathname === "/api/health") {
    json(res, 200, { ok: true, timestamp: Date.now() });
    return;
  }

  const sessionStateMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/state$/);
  if (sessionStateMatch && req.method === "GET") {
    const sessionId = sanitizeId(sessionStateMatch[1]);
    const snapshot = sessions.getSnapshot(sessionId);
    if (!snapshot) {
      json(res, 404, { error: "Session not found" });
      return;
    }
    json(res, 200, snapshot);
    return;
  }

  const modelMatch = pathname.match(
    /^\/api\/sessions\/([^/]+)\/model\/(model\.json|weights\.bin|metadata\.json)$/,
  );
  if (modelMatch && req.method === "GET") {
    const sessionId = sanitizeId(modelMatch[1]);
    const artifactName = modelMatch[2];
    const stored = sessions.getModelArtifacts(sessionId);
    if (!stored) {
      json(res, 404, { error: "Model not ready" });
      return;
    }

    if (artifactName === "weights.bin") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(stored.modelArtifacts.weightData);
      return;
    }

    if (artifactName === "metadata.json") {
      json(res, 200, stored.modelArtifacts.metadata);
      return;
    }

    const modelJson = {
      modelTopology: stored.modelArtifacts.modelTopology,
      weightsManifest: [
        {
          paths: ["weights.bin"],
          weights: stored.modelArtifacts.weightSpecs,
        },
      ],
    };
    json(res, 200, modelJson);
    return;
  }

  if (pathname === "/api/sessions/model" && req.method === "POST") {
    try {
      const raw = await parseRequestBody(req);
      const payload = JSON.parse(raw) as {
        sessionId?: string;
        trainerClientId?: string;
        modelTopology?: unknown;
        weightSpecs?: unknown[];
        weightDataBase64?: string;
        metadata?: Record<string, unknown>;
      };

      const sessionId = sanitizeId(payload.sessionId ?? "");
      const trainerClientId = sanitizeId(payload.trainerClientId ?? "");

      if (!sessionId || !trainerClientId) {
        badRequest(res, "sessionId and trainerClientId are required");
        return;
      }

      if (!sessions.isTrainer(sessionId, trainerClientId)) {
        json(res, 403, {
          error: "Only active trainer can upload model artifacts",
        });
        return;
      }

      if (
        !payload.weightDataBase64 ||
        !payload.modelTopology ||
        !Array.isArray(payload.weightSpecs)
      ) {
        badRequest(res, "Invalid model payload");
        return;
      }

      const artifacts: StoredModelArtifacts = {
        modelTopology: payload.modelTopology,
        weightSpecs: payload.weightSpecs,
        weightData: Buffer.from(payload.weightDataBase64, "base64"),
        metadata: payload.metadata ?? {},
      };

      const saved = sessions.saveModelArtifacts(sessionId, artifacts);
      if (!saved) {
        json(res, 404, { error: "Session not found" });
        return;
      }

      const urls = modelUrls(sessionId, saved.version);
      broadcastSession(sessionId, {
        type: "MODEL_READY",
        sessionId,
        from: "server",
        payload: {
          version: saved.version,
          ...urls,
        },
      });

      emitSessionUpdate(sessionId);
      json(res, 200, { ok: true, version: saved.version, ...urls });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Invalid request";
      badRequest(res, message);
    }
    return;
  }

  await serveStatic(res, pathname);
});

const wss = new WebSocketServer({
  server: httpServer,
  path: "/ws",
  maxPayload: MAX_JSON_BODY_BYTES,
});

console.log(`[collab-server] Listening on http://localhost:${PORT}`);

wss.on("connection", (ws: WebSocket) => {
  let registeredClient: ConnectedClient | null = null;

  const sendError = (message: string, sessionId: string, from: string) => {
    if (ws.readyState !== 1) {
      return;
    }
    ws.send(
      JSON.stringify({
        type: "ERROR",
        sessionId,
        from: "server",
        to: from,
        payload: { message },
      }),
    );
  };

  ws.on("message", async (raw: Buffer) => {
    let msg: SignalMessage;
    try {
      msg = JSON.parse(raw.toString()) as SignalMessage;
    } catch {
      return;
    }

    const sessionId = sanitizeId(getSessionId(msg));
    const from = sanitizeId(msg.from ?? "");
    if (!sessionId || !from) {
      sendError("sessionId and from are required", sessionId, from);
      return;
    }

    if (msg.type === "HELLO_TRAINER") {
      const payload = msg.payload as {
        displayName?: string;
        classLabels?: string[];
      };
      const displayName = (payload?.displayName ?? "Trainer").slice(0, 48);
      const classLabels = Array.isArray(payload?.classLabels)
        ? payload.classLabels.map((label) => String(label).trim())
        : [];

      const attached = sessions.createOrAttachTrainer(
        sessionId,
        from,
        displayName,
        classLabels,
      );
      if (!attached.ok) {
        sendError(attached.reason, sessionId, from);
        return;
      }

      registeredClient = {
        ws,
        clientId: from,
        sessionId,
        role: "trainer",
        displayName,
      };
      clients.set(from, registeredClient);

      const snapshot = sessions.getSnapshot(sessionId);
      send(registeredClient, {
        type: "WELCOME_TRAINER",
        sessionId,
        from: "server",
        to: from,
        payload: snapshot as unknown as Record<string, unknown>,
      });
      emitSessionUpdate(sessionId);
      console.log(
        `[collab-server] trainer "${displayName}" joined ${sessionId}`,
      );
      return;
    }

    if (msg.type === "HELLO_CONTRIBUTOR") {
      const payload = msg.payload as {
        displayName?: string;
        participantId?: string;
      };
      const displayName = (payload?.displayName ?? "Contributor").slice(0, 48);
      const participantId = sanitizeId(payload?.participantId ?? from);
      const joined = sessions.joinContributor(
        sessionId,
        from,
        participantId,
        displayName,
      );
      if (!joined.ok) {
        sendError(joined.reason, sessionId, from);
        return;
      }

      registeredClient = {
        ws,
        clientId: from,
        sessionId,
        role: "contributor",
        displayName,
        participantId,
      };
      clients.set(from, registeredClient);

      const session = sessions.getSession(sessionId);
      const model = sessions.getModelArtifacts(sessionId);
      send(registeredClient, {
        type: "CLASS_ASSIGNED",
        sessionId,
        from: "server",
        to: from,
        payload: {
          classIndex: joined.contributor.classIndex,
          classLabel: joined.classLabel,
          status: session?.status ?? "collecting",
          modelReady: !!model,
          modelVersion: model?.version ?? 0,
          ...(model ? modelUrls(sessionId, model.version) : {}),
        },
      });
      emitSessionUpdate(sessionId);
      console.log(
        `[collab-server] contributor "${displayName}" joined ${sessionId}`,
      );
      return;
    }

    if (!registeredClient) {
      sendError(
        "HELLO message required before using this socket",
        sessionId,
        from,
      );
      return;
    }

    if (
      registeredClient.clientId !== from ||
      registeredClient.sessionId !== sessionId
    ) {
      sendError("Socket identity mismatch", sessionId, from);
      return;
    }

    if (msg.type === "SAMPLE_UPLOAD") {
      if (registeredClient.role !== "contributor") {
        sendError("Only contributors can upload samples", sessionId, from);
        return;
      }

      const payload = msg.payload as {
        classIndex?: number;
        imageDataUrl?: string;
        captureTs?: number;
      };
      const contributor = sessions
        .getSnapshot(sessionId)
        ?.contributors.find((item) => item.clientId === from);
      const session = sessions.getSession(sessionId);

      if (!contributor || !session) {
        sendError("Contributor is not registered", sessionId, from);
        return;
      }
      if (session.status !== "collecting") {
        send(registeredClient, {
          type: "SAMPLE_REJECTED",
          sessionId,
          from: "server",
          to: from,
          payload: { reason: `Session is ${session.status}` },
        });
        return;
      }

      if (payload.classIndex !== contributor.classIndex) {
        send(registeredClient, {
          type: "SAMPLE_REJECTED",
          sessionId,
          from: "server",
          to: from,
          payload: { reason: "Sample class does not match assigned class" },
        });
        return;
      }

      const imageDataUrl = payload.imageDataUrl;
      if (
        typeof imageDataUrl !== "string" ||
        !imageDataUrl.startsWith("data:image/")
      ) {
        send(registeredClient, {
          type: "SAMPLE_REJECTED",
          sessionId,
          from: "server",
          to: from,
          payload: { reason: "Invalid image payload" },
        });
        return;
      }

      if (Buffer.byteLength(imageDataUrl, "utf8") > MAX_SAMPLE_BYTES) {
        send(registeredClient, {
          type: "SAMPLE_REJECTED",
          sessionId,
          from: "server",
          to: from,
          payload: { reason: "Image payload too large" },
        });
        return;
      }

      const trainerClientId = session.trainerClientId;
      const trainer = clients.get(trainerClientId);
      if (!trainer) {
        send(registeredClient, {
          type: "SAMPLE_REJECTED",
          sessionId,
          from: "server",
          to: from,
          payload: { reason: "Trainer is offline" },
        });
        return;
      }

      send(trainer, {
        type: "SAMPLE_FOR_TRAINER",
        sessionId,
        from,
        to: trainerClientId,
        payload: {
          participantId: contributor.participantId,
          displayName: contributor.displayName,
          classIndex: contributor.classIndex,
          imageDataUrl,
          captureTs: payload.captureTs ?? Date.now(),
        },
      });

      const totals = sessions.recordAcceptedSample(
        sessionId,
        contributor.classIndex,
      );
      send(registeredClient, {
        type: "SAMPLE_ACCEPTED",
        sessionId,
        from: "server",
        to: from,
        payload: totals as unknown as Record<string, unknown>,
      });
      emitSessionUpdate(sessionId);
      return;
    }

    if (msg.type === "TRAINING_START") {
      if (registeredClient.role !== "trainer") {
        sendError("Only trainer can start training", sessionId, from);
        return;
      }
      sessions.setStatus(sessionId, "training");
      broadcastSession(sessionId, {
        type: "TRAINING_STARTED",
        sessionId,
        from: "server",
        payload: { startedAt: Date.now() },
      });
      emitSessionUpdate(sessionId);
      return;
    }

    if (msg.type === "TRAINING_PROGRESS") {
      if (registeredClient.role !== "trainer") {
        sendError("Only trainer can publish progress", sessionId, from);
        return;
      }
      broadcastSession(
        sessionId,
        {
          type: "TRAINING_PROGRESS",
          sessionId,
          from,
          payload: msg.payload ?? {},
        },
        from,
      );
      return;
    }

    if (msg.type === "TRAINING_COMPLETE") {
      if (registeredClient.role !== "trainer") {
        sendError("Only trainer can complete training", sessionId, from);
        return;
      }
      broadcastSession(sessionId, {
        type: "TRAINING_COMPLETE",
        sessionId,
        from,
        payload: msg.payload ?? { finishedAt: Date.now() },
      });
      return;
    }

    if (msg.type === "REQUEST_SESSION_STATE") {
      const snapshot = sessions.getSnapshot(sessionId);
      if (!snapshot) {
        sendError("Session not found", sessionId, from);
        return;
      }
      send(registeredClient, {
        type: "SESSION_UPDATE",
        sessionId,
        from: "server",
        payload: snapshot as unknown as Record<string, unknown>,
      });

      const model = sessions.getModelArtifacts(sessionId);
      if (model) {
        send(registeredClient, {
          type: "MODEL_READY",
          sessionId,
          from: "server",
          payload: {
            version: model.version,
            ...modelUrls(sessionId, model.version),
          },
        });
      }
      return;
    }
  });

  ws.on("close", () => {
    if (!registeredClient) {
      return;
    }

    clients.delete(registeredClient.clientId);

    if (registeredClient.role === "contributor") {
      sessions.removeContributor(
        registeredClient.sessionId,
        registeredClient.clientId,
      );
      emitSessionUpdate(registeredClient.sessionId);
      return;
    }

    const detached = sessions.detachTrainer(
      registeredClient.sessionId,
      registeredClient.clientId,
    );
    if (!detached) {
      return;
    }

    if (sessions.shouldKeepSessionAlive(registeredClient.sessionId)) {
      emitSessionUpdate(registeredClient.sessionId);
      return;
    }

    broadcastSession(registeredClient.sessionId, {
      type: "SESSION_CLOSED",
      sessionId: registeredClient.sessionId,
      from: "server",
      payload: { reason: "Trainer disconnected" },
    });

    for (const client of clients.values()) {
      if (
        client.sessionId === registeredClient.sessionId &&
        client.role === "contributor"
      ) {
        client.ws.close();
        clients.delete(client.clientId);
      }
    }

    sessions.deleteSession(registeredClient.sessionId);
  });

  ws.on("error", (error) => {
    console.error("[collab-server] ws error:", error.message);
  });
});

httpServer.listen(PORT);
