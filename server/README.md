# Teachable Machine Image Collaborative Server

Servidor para entrenar un modelo en un dispositivo central mientras varios moviles aportan muestras por clase.

## Flujo

1. El entrenador abre `http://localhost:8080/trainer.html` y crea una sesion con las clases.
2. Los moviles abren la URL de colaborador con `session` en query string.
3. El servidor asigna automaticamente una clase por usuario (round robin y persistente por participante).
4. Los colaboradores capturan imagenes y el servidor las reenvia al entrenador.
5. El entrenador entrena localmente y publica los artifacts del modelo en el servidor.
6. Todos los colaboradores cargan el modelo final desde el servidor y lo prueban en sus moviles.

## Ejecutar

```bash
npm install
npm start
```

## Tests

```bash
npm test
```

## Endpoints HTTP

- `GET /api/health`
- `GET /api/sessions/:sessionId/state`
- `POST /api/sessions/model` (subida de artifacts por el entrenador activo)
- `GET /api/sessions/:sessionId/model/model.json`
- `GET /api/sessions/:sessionId/model/weights.bin`
- `GET /api/sessions/:sessionId/model/metadata.json`

## Mensajes WebSocket

- `HELLO_TRAINER`
- `HELLO_CONTRIBUTOR`
- `SAMPLE_UPLOAD`
- `TRAINING_START`
- `TRAINING_PROGRESS`
- `TRAINING_COMPLETE`
- `REQUEST_SESSION_STATE`

Eventos del servidor:

- `WELCOME_TRAINER`
- `CLASS_ASSIGNED`
- `SESSION_UPDATE`
- `SAMPLE_FOR_TRAINER`
- `SAMPLE_ACCEPTED`
- `SAMPLE_REJECTED`
- `TRAINING_STARTED`
- `TRAINING_PROGRESS`
- `TRAINING_COMPLETE`
- `MODEL_READY`
- `SESSION_CLOSED`
- `ERROR`
