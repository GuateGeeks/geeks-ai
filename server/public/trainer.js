const state = {
  socket: null,
  sessionId: "",
  trainerClientId:
    localStorage.getItem("tm-trainer-client-id") ||
    `trainer-${crypto.randomUUID().slice(0, 8)}`,
  model: null,
  classLabels: [],
  sampleQueue: Promise.resolve(),
  training: false,
  previewItems: [],
};

localStorage.setItem("tm-trainer-client-id", state.trainerClientId);

const els = {
  sessionId: document.getElementById("sessionId"),
  displayName: document.getElementById("displayName"),
  classLabels: document.getElementById("classLabels"),
  startSession: document.getElementById("startSession"),
  connectionStatus: document.getElementById("connectionStatus"),
  joinUrl: document.getElementById("joinUrl"),
  joinQr: document.getElementById("joinQr"),
  trainButton: document.getElementById("trainButton"),
  epochs: document.getElementById("epochs"),
  trainingStatus: document.getElementById("trainingStatus"),
  sampleCounts: document.getElementById("sampleCounts"),
  contributors: document.getElementById("contributors"),
  capturePreview: document.getElementById("capturePreview"),
  modelLinks: document.getElementById("modelLinks"),
};

function setStatus(el, text, level) {
  el.textContent = text;
  el.dataset.level = level;
}

function randomSessionId() {
  return `session-${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeSessionId(value) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

function wsUrl() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

function parseLabels(raw) {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

async function createTrainerModel(labels) {
  const model = await tmImage.createTeachable(
    { tfjsVersion: tf.version.tfjs },
    { version: 2, alpha: 0.35 },
  );
  model.setLabels(labels);
  return model;
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("No se pudo leer la imagen recibida"));
    img.src = dataUrl;
  });
}

function updateJoinUrl(sessionId) {
  const url = `${window.location.origin}/contributor.html?session=${encodeURIComponent(sessionId)}`;
  els.joinUrl.textContent = url;
  renderJoinQr(url);
}

function renderJoinQr(url) {
  if (!els.joinQr) {
    return;
  }

  const context = els.joinQr.getContext("2d");
  if (context) {
    context.clearRect(0, 0, els.joinQr.width, els.joinQr.height);
  }

  if (!window.QRCode) {
    const fallback = document.createElement("img");
    fallback.src = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(url)}`;
    fallback.alt = "QR de sesion";
    fallback.width = 220;
    fallback.height = 220;
    els.joinQr.replaceWith(fallback);
    els.joinQr = fallback;
    return;
  }

  window.QRCode.toCanvas(
    els.joinQr,
    url,
    {
      width: 220,
      margin: 1,
      color: {
        dark: "#0f2933",
        light: "#ffffff",
      },
    },
    (error) => {
      if (error) {
        console.error("No se pudo generar QR", error);
      }
    },
  );
}

function pushCapturePreview(sample) {
  const className =
    state.classLabels[sample.classIndex] || `Clase ${sample.classIndex + 1}`;
  state.previewItems.unshift({
    imageDataUrl: sample.imageDataUrl,
    className,
    displayName: sample.displayName,
    captureTs: sample.captureTs,
  });
  state.previewItems = state.previewItems.slice(0, 16);
  renderCapturePreview();
}

function renderCapturePreview() {
  if (!els.capturePreview) {
    return;
  }

  els.capturePreview.innerHTML = "";
  if (!state.previewItems.length) {
    const empty = document.createElement("div");
    empty.className = "preview-empty";
    empty.textContent = "Aun no hay capturas";
    els.capturePreview.appendChild(empty);
    return;
  }

  for (const item of state.previewItems) {
    const figure = document.createElement("figure");
    figure.className = "preview-item";
    const img = document.createElement("img");
    img.src = item.imageDataUrl;
    img.alt = `${item.className} por ${item.displayName}`;
    const caption = document.createElement("figcaption");
    caption.textContent = `${item.className} - ${item.displayName}`;
    figure.appendChild(img);
    figure.appendChild(caption);
    els.capturePreview.appendChild(figure);
  }
}

function renderSampleCounts(labels, counts) {
  els.sampleCounts.innerHTML = "";
  for (let i = 0; i < labels.length; i += 1) {
    const li = document.createElement("li");
    li.innerHTML = `<span>${labels[i]}</span><strong>${counts[i] || 0}</strong>`;
    els.sampleCounts.appendChild(li);
  }
}

function renderContributors(contributors, labels) {
  els.contributors.innerHTML = "";
  if (!contributors.length) {
    const li = document.createElement("li");
    li.textContent = "Aun no hay colaboradores conectados";
    els.contributors.appendChild(li);
    return;
  }

  for (const contributor of contributors) {
    const li = document.createElement("li");
    const className =
      labels[contributor.classIndex] || `Clase ${contributor.classIndex + 1}`;
    li.innerHTML = `<span>${contributor.displayName}</span><strong>${className}</strong>`;
    els.contributors.appendChild(li);
  }
}

function arrayBufferToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

async function uploadModelArtifacts(artifacts) {
  const response = await fetch("/api/sessions/model", {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      sessionId: state.sessionId,
      trainerClientId: state.trainerClientId,
      modelTopology: artifacts.modelTopology,
      weightSpecs: artifacts.weightSpecs,
      weightDataBase64: arrayBufferToBase64(artifacts.weightData),
      metadata: state.model.getMetadata(),
    }),
  });

  if (!response.ok) {
    const error = await response
      .json()
      .catch(() => ({ error: "Upload fallo" }));
    throw new Error(error.error || "No se pudo publicar el modelo");
  }
  return response.json();
}

function sendMessage(type, payload = {}) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
    return;
  }
  state.socket.send(
    JSON.stringify({
      type,
      sessionId: state.sessionId,
      from: state.trainerClientId,
      payload,
    }),
  );
}

async function handleIncomingSample(payload) {
  if (!state.model) {
    return;
  }

  pushCapturePreview(payload);
  const img = await loadImage(payload.imageDataUrl);
  await state.model.addExample(payload.classIndex, img);
}

function onSocketMessage(event) {
  const message = JSON.parse(event.data);

  if (message.type === "ERROR") {
    setStatus(els.connectionStatus, message.payload.message, "error");
    return;
  }

  if (message.type === "WELCOME_TRAINER") {
    setStatus(els.connectionStatus, "Conectado como entrenador", "ok");
    setStatus(els.trainingStatus, "Listo para recibir muestras", "ok");
    els.trainButton.disabled = false;
    return;
  }

  if (message.type === "SESSION_UPDATE") {
    const snapshot = message.payload;
    renderSampleCounts(snapshot.classLabels, snapshot.sampleCounts);
    renderContributors(snapshot.contributors || [], snapshot.classLabels);
    if (snapshot.status === "training") {
      setStatus(els.trainingStatus, "Entrenando...", "warn");
    }
    if (snapshot.status === "ready") {
      setStatus(els.trainingStatus, "Modelo listo para prueba", "ok");
    }
    return;
  }

  if (message.type === "SAMPLE_FOR_TRAINER") {
    state.sampleQueue = state.sampleQueue
      .then(() => handleIncomingSample(message.payload))
      .catch((error) => {
        console.error(error);
      });
    return;
  }

  if (message.type === "MODEL_READY") {
    const { modelUrl, metadataUrl, version } = message.payload;
    els.modelLinks.innerHTML = [
      `<div>Version: ${version}</div>`,
      `<div>Model: <a href="${modelUrl}" target="_blank" rel="noreferrer">${modelUrl}</a></div>`,
      `<div>Metadata: <a href="${metadataUrl}" target="_blank" rel="noreferrer">${metadataUrl}</a></div>`,
    ].join("");
    setStatus(els.trainingStatus, "Modelo publicado", "ok");
  }
}

async function startSession() {
  const sessionId = sanitizeSessionId(
    els.sessionId.value.trim() || randomSessionId(),
  );
  const labels = parseLabels(els.classLabels.value);

  if (labels.length < 2) {
    setStatus(els.connectionStatus, "Define al menos 2 clases", "error");
    return;
  }

  state.sessionId = sessionId;
  state.classLabels = labels;
  els.sessionId.value = sessionId;
  updateJoinUrl(sessionId);

  if (!state.model) {
    setStatus(els.trainingStatus, "Creando modelo base...", "warn");
    state.model = await createTrainerModel(labels);
    renderSampleCounts(
      labels,
      labels.map(() => 0),
    );
  }

  const socket = new WebSocket(wsUrl());
  state.socket = socket;

  socket.addEventListener("open", () => {
    sendMessage("HELLO_TRAINER", {
      displayName: els.displayName.value.trim() || "Entrenador",
      classLabels: labels,
    });
  });

  socket.addEventListener("message", onSocketMessage);

  socket.addEventListener("close", () => {
    setStatus(els.connectionStatus, "Desconectado", "warn");
  });

  socket.addEventListener("error", () => {
    setStatus(els.connectionStatus, "Error de socket", "error");
  });
}

async function trainAndPublish() {
  if (!state.model || state.training) {
    return;
  }

  state.training = true;
  els.trainButton.disabled = true;
  setStatus(els.trainingStatus, "Entrenando en este dispositivo...", "warn");
  sendMessage("TRAINING_START");

  const epochs = Math.max(1, Number(els.epochs.value || 20));

  await state.sampleQueue;

  await state.model.train(
    {
      denseUnits: 100,
      epochs,
      learningRate: 0.001,
      batchSize: 16,
    },
    {
      onEpochEnd: async (epoch, logs) => {
        sendMessage("TRAINING_PROGRESS", {
          epoch,
          acc: logs && typeof logs.acc === "number" ? logs.acc : null,
          loss: logs && typeof logs.loss === "number" ? logs.loss : null,
        });
      },
    },
  );

  sendMessage("TRAINING_COMPLETE");

  let modelArtifacts = null;
  await state.model.save(
    tf.io.withSaveHandler(async (artifacts) => {
      modelArtifacts = artifacts;
      return {
        modelArtifactsInfo: {
          dateSaved: new Date(),
          modelTopologyType: "JSON",
        },
      };
    }),
  );

  if (!modelArtifacts) {
    throw new Error("No se pudo exportar el modelo entrenado");
  }

  const response = await uploadModelArtifacts(modelArtifacts);
  els.modelLinks.innerHTML = [
    `<div>Version: ${response.version}</div>`,
    `<div>Model: <a href="${response.modelUrl}" target="_blank" rel="noreferrer">${response.modelUrl}</a></div>`,
    `<div>Metadata: <a href="${response.metadataUrl}" target="_blank" rel="noreferrer">${response.metadataUrl}</a></div>`,
  ].join("");

  setStatus(els.trainingStatus, "Modelo entrenado y publicado", "ok");
  els.trainButton.disabled = false;
  state.training = false;
}

function applyUrlDefaults() {
  const url = new URL(window.location.href);
  const session = sanitizeSessionId(url.searchParams.get("session") || "");
  const classes = url.searchParams.get("classes");
  if (session) {
    els.sessionId.value = session;
  }
  if (classes) {
    els.classLabels.value = classes.split("|").join(",");
  }
}

els.startSession.addEventListener("click", () => {
  startSession().catch((error) => {
    setStatus(els.connectionStatus, error.message, "error");
  });
});

els.trainButton.addEventListener("click", () => {
  trainAndPublish().catch((error) => {
    state.training = false;
    els.trainButton.disabled = false;
    setStatus(els.trainingStatus, error.message, "error");
  });
});

applyUrlDefaults();
renderCapturePreview();
