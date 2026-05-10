# CPU Scheduler Ultimate — Real System Data

## What's New (Upgraded)

- **Real CPU usage** per-core via `systeminformation`
- **Real running processes** with PID, name, CPU%, memory (Processes tab)
- **Real memory usage** (used/total GB, percent)
- **Real CPU temperature** per-core (if OS exposes it)
- **Real GPU data** (NVIDIA via nvidia-smi, some AMD) — falls back to CPU-derived estimate clearly labeled `EST. FROM CPU`
- **1-second updates** (was 1.5s)
- **Default mode: Real** (auto-falls back to Simulation if backend not running)
- **New `/api/processes` endpoint** — top 30 processes by CPU usage
- **Dual process view** — real OS processes + scheduler simulation queue

## Quick Start

### Windows
```
Double-click INSTALL.bat
```

### Manual
```bash
# Terminal 1 — Backend
cd backend
npm install
node server.js

# Terminal 2 — Frontend
cd frontend
npm install
npm run dev
```

Open http://localhost:5173

## Data Modes (top-right toggle)
| Mode | Behavior |
|------|----------|
| **Real** | All data from OS via backend API. Falls back to simulation if backend down. |
| **Hybrid** | Real CPU/RAM/Temp + simulated GPU if GPU data unavailable |
| **Sim** | Pure simulation (no backend needed) |

## GPU Note
GPU utilization is only available on NVIDIA cards (requires nvidia-smi) and some AMD configurations.
On unsupported systems, GPU is estimated from real CPU load and clearly labeled `EST. FROM CPU`.
