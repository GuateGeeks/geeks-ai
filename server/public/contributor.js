const state = {
  socket: null,
  sessionId: "",
  clientId: `contrib-${crypto.randomUUID().slice(0, 8)}`,
  participantId: "",
  displayName: localStorage.getItem("tm-contributor-display-name") || "Movil",
  classIndex: null,
  classLabel: "",
  stream: null,
  model: null,
  modelUrl: "",
  metadataUrl: "",
  facingMode: "environment",
  mode: "collect",
};

function participantStorageKey(sessionId) {
  return `tm-contributor-participant-id:${sessionId}`;
}

const els = {
  camera: document.getElementById("camera"),
  captureCanvas: document.getElementById("captureCanvas"),
  connectionStatus: document.getElementById("connectionStatus"),
  assignedClass: document.getElementById("assignedClass"),
  captureButton: document.getElementById("captureButton"),
  captureStatus: document.getElementById("captureStatus"),
  captureLabel: document.getElementById("captureLabel"),
  switchCameraButton: document.getElementById("switchCameraButton"),
  modeBanner: document.getElementById("modeBanner"),
  predictionSheet: document.getElementById("predictionSheet"),
  predictions: document.getElementById("predictions"),
};

function setPill(el, text, level) {
  el.textContent = text;
  el.dataset.level = level;
}

function sanitizeSessionId(value) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

function wsUrl() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

function showCaptureFeedback(text, level = "warn") {
  els.captureStatus.textContent = text;
  els.captureStatus.dataset.level = level;
}

function setMode(nextMode) {
  state.mode = nextMode;
  if (nextMode === "collect") {
    els.captureButton.disabled = state.classIndex === null;
    els.captureLabel.textContent = "Capturar";
    els.predictionSheet.hidden = true;
    els.modeBanner.hidden = true;
    return;
  }

  if (nextMode === "training") {
    els.captureButton.disabled = true;
    els.captureLabel.textContent = "Pausa";
    els.predictionSheet.hidden = true;
    showCaptureFeedback("Entrenamiento en curso...", "warn");
    return;
  }

  els.captureButton.disabled = !state.model;
  els.captureLabel.textContent = "Probar";
  els.predictionSheet.hidden = false;
}

function sendMessage(type, payload = {}) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
    return;
  }
  state.socket.send(
    JSON.stringify({
      type,
      sessionId: state.sessionId,
      from: state.clientId,
      payload,
    }),
  );
}

function stopCurrentStream() {
  if (!state.stream) {
    return;
  }
  for (const track of state.stream.getTracks()) {
    track.stop();
  }
  state.stream = null;
}

async function startCamera() {
  stopCurrentStream();

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: { ideal: state.facingMode },
      width: { ideal: 1080 },
      height: { ideal: 1080 },
    },
  });

  state.stream = stream;
  els.camera.srcObject = stream;
  await els.camera.play();
  showCaptureFeedback("Camara activa", "ok");
}

async function toggleCamera() {
  state.facingMode =
    state.facingMode === "environment" ? "user" : "environment";
  showCaptureFeedback("Cambiando camara...", "warn");
  await startCamera();
}

function captureDataUrl() {
  const ctx = els.captureCanvas.getContext("2d");
  const side = Math.min(els.camera.videoWidth, els.camera.videoHeight);
  const x = (els.camera.videoWidth - side) / 2;
  const y = (els.camera.videoHeight - side) / 2;
  ctx.drawImage(els.camera, x, y, side, side, 0, 0, 224, 224);
  return els.captureCanvas.toDataURL("image/jpeg", 0.82);
}

function renderPredictions(predictions) {
  const ordered = [...predictions].sort(
    (a, b) => b.probability - a.probability,
  );
  els.predictions.innerHTML = "";
  for (const prediction of ordered.slice(0, 3)) {
    const li = document.createElement("li");
    li.innerHTML = `<span>${prediction.className}</span><strong>${prediction.probability.toFixed(3)}</strong>`;
    els.predictions.appendChild(li);
  }
}

async function autoLoadModelAndEnableTesting() {
  if (!state.modelUrl || !state.metadataUrl) {
    return;
  }
  showCaptureFeedback("Cargando modelo final...", "warn");
  state.model = await tmImage.load(state.modelUrl, state.metadataUrl);
  setMode("testing");
  els.modeBanner.hidden = false;
  showCaptureFeedback("Modo prueba activo", "ok");
}

function onSocketMessage(event) {
  const message = JSON.parse(event.data);

  if (message.type === "ERROR") {
    setPill(els.connectionStatus, message.payload.message, "error");
    return;
  }

  if (message.type === "CLASS_ASSIGNED") {
    state.classIndex = message.payload.classIndex;
    state.classLabel = message.payload.classLabel;
    setPill(els.connectionStatus, "Conectado", "ok");
    setPill(els.assignedClass, `Clase: ${state.classLabel}`, "ok");

    if (message.payload.modelReady) {
      state.modelUrl = message.payload.modelUrl;
      state.metadataUrl = message.payload.metadataUrl;
      autoLoadModelAndEnableTesting().catch((error) => {
        showCaptureFeedback(error.message, "error");
      });
      return;
    }

    setMode("collect");
    return;
  }

  if (message.type === "SAMPLE_ACCEPTED") {
    showCaptureFeedback(
      `Muestra enviada (${message.payload.classSampleCount})`,
      "ok",
    );
    return;
  }

  if (message.type === "SAMPLE_REJECTED") {
    showCaptureFeedback(message.payload.reason, "error");
    return;
  }

  if (message.type === "TRAINING_STARTED") {
    setMode("training");
    return;
  }

  if (message.type === "MODEL_READY") {
    state.modelUrl = message.payload.modelUrl;
    state.metadataUrl = message.payload.metadataUrl;
    autoLoadModelAndEnableTesting().catch((error) => {
      showCaptureFeedback(error.message, "error");
    });
    return;
  }

  if (message.type === "SESSION_CLOSED") {
    setPill(els.connectionStatus, "Sesion cerrada", "warn");
    els.captureButton.disabled = true;
  }
}

async function joinSession() {
  const params = new URL(window.location.href).searchParams;
  const sessionId = sanitizeSessionId(params.get("session") || "");
  if (!sessionId) {
    setPill(els.connectionStatus, "Link invalido (falta session)", "error");
    showCaptureFeedback("Abre el link QR generado por el entrenador", "error");
    els.switchCameraButton.disabled = true;
    els.captureButton.disabled = true;
    return;
  }

  state.sessionId = sessionId;
  state.participantId =
    localStorage.getItem(participantStorageKey(sessionId)) ||
    `mobile-${crypto.randomUUID().slice(0, 8)}`;
  localStorage.setItem(participantStorageKey(sessionId), state.participantId);
  await startCamera();

  const socket = new WebSocket(wsUrl());
  state.socket = socket;

  socket.addEventListener("open", () => {
    setPill(els.connectionStatus, "Conectando...", "warn");
    sendMessage("HELLO_CONTRIBUTOR", {
      displayName: state.displayName,
      participantId: state.participantId,
    });
    sendMessage("REQUEST_SESSION_STATE");
  });

  socket.addEventListener("message", onSocketMessage);

  socket.addEventListener("close", () => {
    setPill(els.connectionStatus, "Desconectado", "warn");
    els.captureButton.disabled = true;
  });

  socket.addEventListener("error", () => {
    setPill(els.connectionStatus, "Error de red", "error");
  });
}

function sendSample() {
  if (state.classIndex === null) {
    return;
  }
  const imageDataUrl = captureDataUrl();
  sendMessage("SAMPLE_UPLOAD", {
    classIndex: state.classIndex,
    imageDataUrl,
    captureTs: Date.now(),
  });
}

async function predictCurrentFrame() {
  if (!state.model) {
    return;
  }
  const imageDataUrl = captureDataUrl();
  const img = new Image();
  img.src = imageDataUrl;
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
  });

  const predictions = await state.model.predict(img);
  renderPredictions(predictions);
  showCaptureFeedback("Prediccion actualizada", "ok");
}

function onCaptureTap() {
  if (state.mode === "collect") {
    sendSample();
    return;
  }
  if (state.mode === "testing") {
    predictCurrentFrame().catch((error) => {
      showCaptureFeedback(error.message, "error");
    });
  }
}

els.switchCameraButton.addEventListener("click", () => {
  toggleCamera().catch((error) => {
    showCaptureFeedback(error.message, "error");
  });
});

els.captureButton.addEventListener("click", onCaptureTap);

joinSession().catch((error) => {
  setPill(els.connectionStatus, error.message, "error");
  showCaptureFeedback(error.message, "error");
});
