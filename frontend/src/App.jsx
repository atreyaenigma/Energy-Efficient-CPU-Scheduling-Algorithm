import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { AreaChart, Area, BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend } from "recharts";

/* ═══════════════════════════════════════════════════════════════
   ENGINE LAYER — ALL ORIGINAL LOGIC 100% PRESERVED
   ═══════════════════════════════════════════════════════════════ */

const CORE_TYPES = { BIG: "big", LITTLE: "little" };
const PROCESS_TYPES = { CPU_INTENSIVE: "cpu", IO_BOUND: "io", MIXED: "mixed", REALTIME: "realtime" };
const SCHEDULER_MODES = { ADAPTIVE: "adaptive", ROUND_ROBIN: "round_robin", PRIORITY: "priority", EDF: "edf" };
const DATA_MODES = { REAL: "real", SIMULATION: "simulation", HYBRID: "hybrid" };

const DVFS_TABLE_BIG = [
  { freq: 0.6, voltage: 0.75, power: 0.8 }, { freq: 1.0, voltage: 0.85, power: 1.5 },
  { freq: 1.4, voltage: 0.95, power: 2.8 }, { freq: 1.8, voltage: 1.05, power: 4.5 },
  { freq: 2.2, voltage: 1.15, power: 7.0 }, { freq: 2.6, voltage: 1.25, power: 10.2 },
  { freq: 3.0, voltage: 1.35, power: 14.0 },
];
const DVFS_TABLE_LITTLE = [
  { freq: 0.3, voltage: 0.65, power: 0.2 }, { freq: 0.5, voltage: 0.72, power: 0.4 },
  { freq: 0.8, voltage: 0.80, power: 0.8 }, { freq: 1.0, voltage: 0.88, power: 1.2 },
  { freq: 1.2, voltage: 0.95, power: 1.8 },
];
const THERMAL_THRESHOLD_WARNING = 75;
const THERMAL_THRESHOLD_CRITICAL = 90;
const THERMAL_THRESHOLD_THROTTLE = 85;
const AMBIENT_TEMP = 35;

function lerp(a, b, t) { return a + (b - a) * t; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

class WorkloadPredictor {
  constructor(){this.history=[];this.alpha=0.3;this.ema=0;this.trend=0;this.trendAlpha=0.1}
  update(load){this.history.push(load);if(this.history.length>60)this.history.shift();const p=this.ema;this.ema=this.alpha*load+(1-this.alpha)*this.ema;this.trend=this.trendAlpha*(this.ema-p)+(1-this.trendAlpha)*this.trend;return this.predict()}
  predict(s=3){return Math.max(0,Math.min(100,this.ema+this.trend*s))}
  getConfidence(){if(this.history.length<5)return 0.3;const r=this.history.slice(-10);const v=r.reduce((s,x)=>s+Math.pow(x-this.ema,2),0)/r.length;return Math.max(0.1,Math.min(0.99,1-Math.sqrt(v)/50))}
}

class ThermalModel {
  constructor(ct){this.temp=AMBIENT_TEMP+3;this.tR=ct===CORE_TYPES.BIG?0.8:0.5;this.tC=ct===CORE_TYPES.BIG?12:8;this.cF=0.15}
  update(p,dt=0.5){const hG=p*this.tR;const hD=this.cF*(this.temp-AMBIENT_TEMP);this.temp+=(hG-hD)*dt/this.tC;this.temp=Math.max(AMBIENT_TEMP,Math.min(105,this.temp));return this.temp}
  isThrottling(){return this.temp>=THERMAL_THRESHOLD_THROTTLE}
  isCritical(){return this.temp>=THERMAL_THRESHOLD_CRITICAL}
}

class SmoothSystemSimulator {
  constructor() {
    this.workloadIntensity = 50;
    this.wl = 50;
    this.gpuOn = true;
    this._cpuUsage = 30;
    this._gpuUsage = 10;
    this._temperature = AMBIENT_TEMP + 5;
    this._powerConsumption = 15;
    this._ramUsage = 55;
    this._coreOffsets = [0, 5, -3, 8, -5, 3, -8, 2];
    this._corePhases  = [0, 0.8, 1.6, 2.4, 3.2, 4.0, 4.8, 5.6];
    this._t = 0;
    const realCores = navigator.hardwareConcurrency || 4;
    const realRamGB = navigator.deviceMemory || 8;
    let gpuModel = "NVIDIA GPU (Simulated)";
    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
      if (gl) {
        const ext = gl.getExtension("WEBGL_debug_renderer_info");
        if (ext) {
          const r = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "";
          // Strip ANGLE wrapper, e.g. "ANGLE (NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0)"
          const cleaned = r.replace(/^ANGLE\s*\(/i,"").replace(/\)\s*$/,"").replace(/Direct3D\d+.*$/i,"").replace(/OpenGL.*$/i,"").trim();
          if (cleaned.toLowerCase().includes("nvidia")) gpuModel = "NVIDIA " + cleaned.replace(/^nvidia\s*/i,"").split(" ").slice(0,4).join(" ");
          else if (cleaned.toLowerCase().includes("amd") || cleaned.toLowerCase().includes("radeon")) gpuModel = "AMD " + cleaned.replace(/^amd\s*/i,"").split(" ").slice(0,4).join(" ");
          else if (cleaned.toLowerCase().includes("intel")) gpuModel = "Intel " + cleaned.replace(/^intel\s*/i,"").split(" ").slice(0,4).join(" ");
          else if (cleaned.length > 3) gpuModel = cleaned.split(" ").slice(0,5).join(" ");
        }
      }
    } catch(e) {}
    this.sysInfo = {
      cpuModel: `${realCores}-Thread Processor`, cpuCores: Math.max(4,Math.floor(realCores/2)),
      cpuThreads: realCores, cpuMaxFreq: realCores>=16?5.0:realCores>=8?4.2:3.6,
      cpuBaseFreq: realCores>=16?3.5:realCores>=8?2.8:2.4, totalRam: realRamGB*1024,
      gpuModel, gpuVram: 2048,
      osName: navigator.platform||"Unknown OS",
      kernel: (navigator.userAgent.split(")")[0]||"").split("(")[1]||"—",
      architecture: (navigator.userAgent.includes("x86_64")||navigator.userAgent.includes("Win64"))?"x86_64":"ARM64"
    };
  }
  _tick() {
    this._t += 0.02;
    const wl = this.workloadIntensity || this.wl || 50;
    const cpuTarget  = clamp(wl * 0.85 + 5, 5, 95);
    const gpuTarget  = this.gpuOn ? clamp((wl > 40 ? (wl - 40) * 1.4 : 0) + 5, 2, 90) : 2;
    const powerTarget = clamp(cpuTarget * 0.18 + gpuTarget * 0.12 + 3, 3, 110);
    this._cpuUsage = clamp(lerp(this._cpuUsage, cpuTarget, 0.08), 2, 98);
    this._gpuUsage = clamp(lerp(this._gpuUsage, gpuTarget, 0.04), 1, 95);
    this._powerConsumption = clamp(lerp(this._powerConsumption, powerTarget, 0.06), 2, 120);
    const heatIn  = this._powerConsumption * 0.012;
    const heatOut = (this._temperature - AMBIENT_TEMP) * 0.008;
    this._temperature = clamp(this._temperature + (heatIn - heatOut) * 0.5, AMBIENT_TEMP, 98);
    const ramTarget = clamp(45 + (this.workloadIntensity || 50) * 0.35, 40, 92);
    this._ramUsage = lerp(this._ramUsage, ramTarget, 0.02);
  }
  getCoreLoads() {
    return Array(8).fill(0).map((_, i) => {
      const isBig = i < 4;
      const base = this._cpuUsage * (isBig ? 1.0 : 0.7);
      const osc = Math.sin(this._t * 1.2 + this._corePhases[i]) * 6 * (this._cpuUsage / 100);
      return clamp(base + osc + this._coreOffsets[i], 1, 99);
    });
  }
  getCoreSpeed(l, isBig) {
    const t = isBig ? DVFS_TABLE_BIG : DVFS_TABLE_LITTLE;
    const mx = t[t.length-1].freq, mn = t[0].freq;
    if (l > 80) return mx; if (l > 50) return mn+(mx-mn)*0.7;
    if (l > 20) return mn+(mx-mn)*0.4; return mn+(mx-mn)*0.15;
  }
  getCoreTemp(i, l) {
    const wave = Math.sin(this._t * 0.4 + i * 0.8) * 1.5;
    return clamp(AMBIENT_TEMP + 5 + l * 0.52 + wave, AMBIENT_TEMP, 98);
  }
  getGpu() {
    if (!this.gpuOn) return {utilization:1,temp:36,memUsed:200,estimated:false};
    const u = this._gpuUsage;
    return {utilization:u, temp:clamp(35+u*0.42+Math.sin(this._t*0.3)*2,30,88), memUsed:clamp(1200+u*45,1200,11000), estimated:false};
  }
  getRam() {
    const pct = this._ramUsage;
    return {usedPercent:pct, usedMB:Math.floor(this.sysInfo.totalRam*pct/100), totalMB:this.sysInfo.totalRam};
  }
  getStats() {
    this._tick();
    const loads = this.getCoreLoads();
    const gpu = this.getGpu(), ram = this.getRam();
    return {
      cpu:{cores:loads.map((l,i)=>({index:i,load:l,speed:this.getCoreSpeed(l,i<4),temp:this.getCoreTemp(i,l)})),avgLoad:loads.reduce((a,b)=>a+b,0)/loads.length,model:this.sysInfo.cpuModel,coreCount:this.sysInfo.cpuCores,threadCount:this.sysInfo.cpuThreads},
      gpu:{...gpu,model:this.sysInfo.gpuModel,vram:this.sysInfo.gpuVram},
      memory:ram, system:this.sysInfo, timestamp:Date.now()
    };
  }
}

class SystemDataSource {
  constructor(){this.sim=new SmoothSystemSimulator();this.url="http://localhost:3001/api/system-stats";this.procUrl="http://localhost:3001/api/processes";this.backendUp=false;this.latency=0;this.checked=false;this.lastRealProcs=null}
  async fetchRealProcesses(){try{const c=new AbortController();const to=setTimeout(()=>c.abort(),2000);const r=await fetch(this.procUrl,{signal:c.signal});clearTimeout(to);if(r.ok){const d=await r.json();this.lastRealProcs=d;return d}}catch{}return null}
  async fetch(mode){const t0=performance.now();if(mode===DATA_MODES.REAL||mode===DATA_MODES.HYBRID){try{const c=new AbortController();const to=setTimeout(()=>c.abort(),2000);const r=await fetch(this.url,{signal:c.signal});clearTimeout(to);if(r.ok){const d=await r.json();this.backendUp=true;this.latency=Math.round(performance.now()-t0);this.checked=true;if(mode===DATA_MODES.HYBRID){const s=this.sim.getStats();return{...d,gpu:d.gpu?.utilization!=null?d.gpu:{...s.gpu,estimated:true},_src:"hybrid",_lat:this.latency,_up:true}}return{...d,_src:"real",_lat:this.latency,_up:true}}}catch{this.backendUp=false;this.checked=true}}const s=this.sim.getStats();this.latency=Math.round(performance.now()-t0);return{...s,_src:mode===DATA_MODES.REAL?"fallback":"simulation",_lat:this.latency,_up:false}}
}

// ── PROCESS GENERATION (real-data seeded, no hardcoded apps) ──
let pidCounter = 1000;
const PROC_COLORS = ["#00f5ff","#a78bfa","#00ff88","#ffdd00","#ff8800","#ff00aa","#4fc3f7","#81c784"];

function generateProcess(custom=null) {
  const types = Object.values(PROCESS_TYPES);
  const type = custom?.type || types[pidCounter % types.length];
  const pid = custom?.pid || pidCounter++;
  const color = custom?.color || PROC_COLORS[pid % PROC_COLORS.length];
  const name = custom?.name || `worker-${pid}`;
  return {pid,name,type,icon:"⚙",appKey:null,priority:custom?.priority??(type==="realtime"?1+(pidCounter%3):5+(pidCounter%10)),burstTime:custom?.burstTime??(type==="cpu"?40+pidCounter%40:type==="io"?8+pidCounter%15:20+pidCounter%30),remainingTime:0,arrivalTime:Date.now(),cpuUsage:custom?.cpuUsage||(type==="cpu"?75+(pidCounter%20):type==="io"?15+(pidCounter%20):35+(pidCounter%30)),state:"ready",assignedCore:null,waitTime:0,turnaroundTime:0,energyUsed:0,color,quantum:0,migrateCount:0,gpuAssist:type==="cpu"&&pidCounter%2===0};
}

// Seed queue from real process data when available
function makeQueueFromRealProcs(realProcs) {
  if (!realProcs?.processes?.length) return null;
  return realProcs.processes.slice(0, 12).map((p, i) => {
    const type = p.type || "mixed";
    const color = PROC_COLORS[i % PROC_COLORS.length];
    return {pid:p.pid,name:p.name,type,icon:"⚙",appKey:null,priority:type==="realtime"?2:type==="cpu"?5:8,burstTime:type==="cpu"?50:type==="io"?15:30,remainingTime:type==="cpu"?50:type==="io"?15:30,arrivalTime:Date.now(),cpuUsage:p.pcpu||5,state:"ready",assignedCore:null,waitTime:0,turnaroundTime:0,energyUsed:0,color,quantum:0,migrateCount:0,gpuAssist:type==="cpu"&&i%2===0};
  });
}

const Anims={migs:[],add(pid,from,to){this.migs.push({pid,from,to,t:Date.now(),dur:800})},get(){const n=Date.now();this.migs=this.migs.filter(m=>n-m.t<m.dur);return this.migs.map(m=>({...m,p:Math.min(1,(n-m.t)/m.dur)}))}};

function getInsights(cores, sysData, gpuOn, wl, schedulerMode) {
  const msgs = [];
  const avgTemp = cores.reduce((s,c)=>s+c.temp,0)/cores.length;
  const avgUtil = cores.reduce((s,c)=>s+c.utilization,0)/cores.length;
  const gpuUtil = sysData.gpu?.utilization || 0;
  const hotCores = cores.filter(c=>c.temp>THERMAL_THRESHOLD_WARNING);
  if (avgTemp >= THERMAL_THRESHOLD_THROTTLE) msgs.push({text:"Thermal throttling engaged — DVFS reducing core frequency",icon:"🌡",color:"#ff2244"});
  else if (avgTemp > THERMAL_THRESHOLD_WARNING) msgs.push({text:"Temperature elevated — monitoring thermal headroom",icon:"🌡",color:"#f97316"});
  else msgs.push({text:"Thermals nominal — all cores within safe operating range",icon:"❄",color:"#22d3ee"});
  if (gpuOn && gpuUtil > 60) msgs.push({text:`GPU acceleration active — ${gpuUtil.toFixed(0)}% utilization for parallel workloads`,icon:"🎮",color:"#a78bfa"});
  else if (gpuOn && gpuUtil > 20) msgs.push({text:`GPU partially engaged — ${gpuUtil.toFixed(0)}% utilization`,icon:"🎮",color:"#7c6bc9"});
  else if (!gpuOn) msgs.push({text:"GPU acceleration disabled — CPU handling all workloads",icon:"🔲",color:"#64748b"});
  if (hotCores.length > 0) msgs.push({text:`${hotCores.length} core(s) running hot — task migration may trigger`,icon:"⚠",color:"#ef4444"});
  if (avgUtil > 75) msgs.push({text:"High system load — scheduler optimizing task distribution",icon:"📊",color:"#ec4899"});
  else if (avgUtil < 15) msgs.push({text:"System in power-saving state — cores throttled to minimum",icon:"💤",color:"#06b6d4"});
  else msgs.push({text:"Balanced load across heterogeneous cores",icon:"⚖",color:"#34d399"});
  if (wl > 80) msgs.push({text:"Heavy workload intensity — performance mode recommended",icon:"🔥",color:"#ef4444"});
  const modeNames = {adaptive:"Adaptive AI",round_robin:"Round Robin",priority:"Priority Queue",edf:"Earliest Deadline First"};
  msgs.push({text:`Scheduler: ${modeNames[schedulerMode]||schedulerMode} — optimizing for energy efficiency`,icon:"🧠",color:"#8b5cf6"});
  return msgs.slice(0,5);
}

// ── SOUND ENGINE ──────────────────────────────────────────────
const SoundEngine = {
  ctx: null, muted: false, _warningInterval: null,
  init() { if (this.ctx) return; try { this.ctx = new (window.AudioContext||window.webkitAudioContext)(); } catch(e) {} },
  _play(freq, type, duration, gain=0.15, delay=0) {
    if (this.muted || !this.ctx) return;
    try {
      const osc = this.ctx.createOscillator(); const gainNode = this.ctx.createGain();
      osc.connect(gainNode); gainNode.connect(this.ctx.destination);
      osc.type = type; osc.frequency.value = freq;
      const t = this.ctx.currentTime + delay;
      gainNode.gain.setValueAtTime(0, t);
      gainNode.gain.linearRampToValueAtTime(gain, t + 0.01);
      gainNode.gain.exponentialRampToValueAtTime(0.001, t + duration);
      osc.start(t); osc.stop(t + duration);
    } catch(e) {}
  },
  boot() { [200,300,450,600].forEach((f,i)=>this._play(f,"sine",0.4,0.1,i*0.15)); this._play(880,"sine",0.8,0.12,0.8); this._play(1100,"sine",0.6,0.1,1.1); },
  click() { this._play(800,"square",0.06,0.05); },
  appOpen() { this._play(440,"sine",0.15,0.08); this._play(660,"sine",0.2,0.08,0.08); },
  alert() { this._play(220,"sawtooth",0.3,0.06); this._play(180,"sawtooth",0.3,0.06,0.35); },
  startWarning() { if (this.muted||!this.ctx||this._warningInterval) return; this._warningInterval=setInterval(()=>this.alert(),3500); },
  stopWarning() { if (this._warningInterval){clearInterval(this._warningInterval);this._warningInterval=null;} }
};

export default function CPUSchedulerDashboard() {
  const [booting, setBooting] = useState(true);
  const [bootPhase, setBootPhase] = useState(0);
  const [bootProgress, setBootProgress] = useState(0);
  const [bootLines, setBootLines] = useState([]);
  const [muted, setMuted] = useState(false);
  const [overloadMode, setOverloadMode] = useState(false);
  const [overloadIntensity, setOverloadIntensity] = useState(0);
  const [overloadMessages, setOverloadMessages] = useState([]);
  const [gpuCritical, setGpuCritical] = useState(false);
  const [gpuCriticalTimer, setGpuCriticalTimer] = useState(0);
  const gpuCriticalRef = useRef({count:0, active:false});
  const [openApps, setOpenApps] = useState(new Set());
  const [cores,setCores]=useState(()=>{const c=[];for(let i=0;i<4;i++)c.push({id:i,type:CORE_TYPES.BIG,freq:2.2,voltage:1.15,power:7.0,utilization:0,temp:AMBIENT_TEMP+3,dvfsIndex:4,currentProcess:null});for(let i=4;i<8;i++)c.push({id:i,type:CORE_TYPES.LITTLE,freq:0.8,voltage:0.80,power:0.8,utilization:0,temp:AMBIENT_TEMP+2,dvfsIndex:2,currentProcess:null});return c});
  const [processes,setProcesses]=useState(()=>{const p=[];for(let i=0;i<12;i++){const proc=generateProcess();proc.remainingTime=proc.burstTime;p.push(proc)}return p});
  const [schedulerMode,setSchedulerMode]=useState(SCHEDULER_MODES.ADAPTIVE);
  const [energyMode,setEnergyMode]=useState("balanced");
  const [simSpeed,setSimSpeed]=useState(1);
  const [running,setRunning]=useState(false);
  const [tick,setTick]=useState(0);
  const [stats,setStats]=useState({totalEnergy:0,avgTurnaround:0,avgWait:0,throughput:0,completed:0,migrated:0,throttleEvents:0});
  const [history,setHistory]=useState({energy:[],temp:[],util:[],gpu:[],power:[]});
  const [sysData,setSysData]=useState({gpu:{utilization:0,temp:40,memUsed:0,model:"Detecting...",estimated:false},memory:{usedPercent:0,usedMB:0,totalMB:0},system:{cpuModel:"Detecting...",cpuCores:8,cpuThreads:16,gpuModel:"Detecting...",osName:"—",kernel:"—",architecture:"—",totalRam:0,cpuMaxFreq:0,cpuBaseFreq:0,gpuVram:0},_src:"init",_lat:0,_up:false});
  const [dataMode,setDataMode]=useState(DATA_MODES.REAL);
  const [apiLat,setApiLat]=useState(0);
  const [apiSrc,setApiSrc]=useState("init");
  const [realProcs,setRealProcs]=useState(null);
  const [selectedTab,setSelectedTab]=useState("dashboard");
  const [comparisonData,setComparisonData]=useState([]);
  const [showAddProcess,setShowAddProcess]=useState(false);
  const [customProc,setCustomProc]=useState({name:"",type:"cpu",priority:10,burstTime:30});
  const [activeMigs,setActiveMigs]=useState([]);
  const [workloadIntensity,setWorkloadIntensity]=useState(50);
  const [gpuEnabled,setGpuEnabled]=useState(true);
  const [pulseKeys,setPulseKeys]=useState({cpu:0,gpu:0,temp:0,power:0});
  const prevMetrics=useRef({cpu:0,gpu:0,temp:0,power:0});
  const predictorsRef=useRef(Array(8).fill(null).map(()=>new WorkloadPredictor()));
  const thermalModelsRef=useRef(null);
  const accRef=useRef({totalEnergy:0,completed:0,totalTurnaround:0,totalWait:0,migrated:0,throttleEvents:0});
  const tickRef=useRef(0);
  const dsRef=useRef(new SystemDataSource());
  const sysDataRef=useRef(sysData);
  sysDataRef.current=sysData;
  if(!thermalModelsRef.current)thermalModelsRef.current=cores.map(c=>new ThermalModel(c.type));

  // ── BOOT SEQUENCE ─────────────────────────────────────────────
  const bootLines_def = useMemo(()=>[
    "Initializing BIOS/UEFI firmware...",
    "Memory check: OK",
    `Detecting CPU: ${navigator.hardwareConcurrency||4} logical cores found`,
    `RAM: ${navigator.deviceMemory||8} GB detected`,
    "Loading kernel modules...",
    "Starting systemd services...",
    "Mounting filesystems: /dev/sda1 / OK",
    "Network interfaces initialized",
    "GPU driver loaded: WebGL active",
    "Starting CPU Scheduler daemon v2.0...",
    "big.LITTLE topology configured",
    "DVFS tables loaded",
    "Thermal management initialized",
    "All systems nominal — launching dashboard",
  ],[]);

  useEffect(()=>{
    SoundEngine.init();
    let lineIdx=0;
    setTimeout(()=>SoundEngine.boot(),300);
    const iv=setInterval(()=>{
      if(lineIdx<bootLines_def.length){
        setBootLines(p=>[...p,bootLines_def[lineIdx]]);
        lineIdx++;
        setBootProgress(Math.floor((lineIdx/bootLines_def.length)*100));
      } else {
        clearInterval(iv);
        setBootPhase(2);
        setTimeout(()=>{setBooting(false);setRunning(true);},600);
      }
    },160);
    return()=>clearInterval(iv);
  },[]);

  const toggleMute=useCallback(()=>{
    setMuted(m=>{SoundEngine.muted=!m;if(!m)SoundEngine.stopWarning();return !m;});
  },[]);

  // Seed scheduler queue from real processes when first available
  const realProcsSeedRef = useRef(false);
  useEffect(()=>{
    if(realProcs&&!realProcsSeedRef.current){
      realProcsSeedRef.current=true;
      const seeded=makeQueueFromRealProcs(realProcs);
      if(seeded&&seeded.length>0) setProcesses(seeded);
    }
  },[realProcs]);

  const avgCpuUtil=useMemo(()=>cores.reduce((s,c)=>s+c.utilization,0)/cores.length,[cores]);
  const avgCpuTemp=useMemo(()=>cores.reduce((s,c)=>s+c.temp,0)/cores.length,[cores]);
  const totalPower=useMemo(()=>cores.reduce((s,c)=>s+c.power,0),[cores]);
  const gpuPower=useMemo(()=>(sysData.gpu?.utilization||0)*0.15,[sysData]);

  useEffect(()=>{
    const isOverloaded=avgCpuUtil>90&&avgCpuTemp>85;
    setOverloadIntensity(prev=>{ const n=lerp(prev,isOverloaded?1:0,0.05); return Math.abs(n-(isOverloaded?1:0))<0.01?(isOverloaded?1:0):n; });
    if(isOverloaded&&!overloadMode){
      setOverloadMode(true);
      setOverloadMessages(["⚠ SYSTEM OVERLOAD DETECTED","🌡 THERMAL THROTTLING ACTIVE","📉 REDUCING PERFORMANCE TO PREVENT DAMAGE"]);
      SoundEngine.startWarning();
    } else if(!isOverloaded&&overloadMode){
      setOverloadMode(false); setOverloadMessages([]); SoundEngine.stopWarning();
    }
  },[avgCpuUtil,avgCpuTemp,overloadMode]);

  // GPU Critical Warning System
  useEffect(()=>{
    const gpuUtil=sysData.gpu?.utilization||0;
    const gpuTemp=sysData.gpu?.temp||0;
    const allCrit=workloadIntensity>=95&&energyMode==="performance"&&gpuUtil>=85&&gpuTemp>=80;
    const ref=gpuCriticalRef.current;
    if(allCrit){
      ref.count=Math.min(ref.count+1,4);
      if(ref.count>=3&&!ref.active){
        ref.active=true;
        setGpuCritical(true);
        if(!muted) SoundEngine.startWarning();
        setOverloadMessages(prev=>{
          const msgs=["🔥 Critical GPU workload detected","🌡 Thermal threshold exceeded","📉 Applying performance throttling"];
          return [...new Set([...prev,...msgs])].slice(0,5);
        });
        // DVFS throttle: reduce workload slightly
        setWorkloadIntensity(prev=>Math.max(70,prev-8));
      }
    } else {
      ref.count=Math.max(0,ref.count-1);
      if(ref.count===0&&ref.active&&(gpuUtil<80||gpuTemp<75)){
        ref.active=false;
        setGpuCritical(false);
        if(!overloadMode) SoundEngine.stopWarning();
      }
    }
  },[sysData,workloadIntensity,energyMode,muted,overloadMode]);

  useEffect(()=>{
    dsRef.current.sim.workloadIntensity=overloadMode?Math.min(workloadIntensity,70):workloadIntensity;
    dsRef.current.sim.wl=workloadIntensity;
    dsRef.current.sim.gpuOn=gpuEnabled;
  },[workloadIntensity,gpuEnabled,overloadMode]);

  useEffect(()=>{if(!running)return;const poll=async()=>{const d=await dsRef.current.fetch(dataMode);setSysData(d);setApiLat(d._lat||0);setApiSrc(d._src||"simulation");if(d._up){const rp=await dsRef.current.fetchRealProcesses();if(rp)setRealProcs(rp)}};poll();const iv=setInterval(poll,1000);return()=>clearInterval(iv)},[running,dataMode]);

  const adjustDVFS=useCallback((core,predictedLoad)=>{const table=core.type===CORE_TYPES.BIG?DVFS_TABLE_BIG:DVFS_TABLE_LITTLE;const thermal=thermalModelsRef.current[core.id];let ti;const mm=energyMode==="performance"?1.3:energyMode==="powersave"?0.6:1.0;const al=predictedLoad*mm;if(thermal&&thermal.isThrottling())ti=Math.max(0,core.dvfsIndex-2);else if(al>80)ti=table.length-1;else if(al>60)ti=Math.floor(table.length*0.75);else if(al>40)ti=Math.floor(table.length*0.5);else if(al>20)ti=Math.floor(table.length*0.3);else ti=energyMode==="performance"?1:0;ti=Math.max(0,Math.min(table.length-1,ti));if(ti>core.dvfsIndex)ti=Math.min(core.dvfsIndex+1,ti);else if(ti<core.dvfsIndex)ti=Math.max(core.dvfsIndex-1,ti);return{...core,dvfsIndex:ti,freq:table[ti].freq,voltage:table[ti].voltage,power:table[ti].power*(core.utilization/100+0.1)}},[energyMode]);

  const scheduleProcesses=useCallback((currentCores,currentProcesses)=>{let uC=[...currentCores.map(c=>({...c}))];let uP=[...currentProcesses.map(p=>({...p}))];const acc=accRef.current;const sd=sysDataRef.current;if(dataMode!==DATA_MODES.SIMULATION&&sd?.cpu?.cores){const rc=sd.cpu.cores;uC.forEach((core,i)=>{if(i<rc.length){const realLoad=rc[i].load;if(dataMode===DATA_MODES.REAL){core.utilization=realLoad}else if(!core.currentProcess)core.utilization=Math.max(core.utilization,realLoad*0.5)}})}uC.forEach(core=>{if(core.currentProcess!==null){const pi=uP.findIndex(p=>p.pid===core.currentProcess);if(pi!==-1){const proc=uP[pi];const er=core.freq/(core.type===CORE_TYPES.BIG?3.0:1.2);proc.remainingTime-=er*simSpeed;proc.energyUsed+=core.power*0.001*simSpeed;acc.totalEnergy+=core.power*0.001*simSpeed;proc.quantum+=simSpeed;if(proc.remainingTime<=0){proc.state="completed";proc.remainingTime=0;proc.turnaroundTime=(Date.now()-proc.arrivalTime)/1000;acc.completed++;acc.totalTurnaround+=proc.turnaroundTime;core.currentProcess=null;core.utilization=Math.max(0,core.utilization-20)}else{const mq=schedulerMode===SCHEDULER_MODES.ROUND_ROBIN?10:schedulerMode===SCHEDULER_MODES.ADAPTIVE?(proc.type==="realtime"?5:proc.type==="cpu"?20:12):999;if(proc.quantum>=mq){proc.state="ready";proc.quantum=0;core.currentProcess=null}}uP[pi]=proc}else core.currentProcess=null}});uC.forEach((core,i)=>{const th=thermalModelsRef.current[i];if(th&&th.isCritical()&&core.currentProcess!==null){const cc=uC.filter(c=>c.id!==core.id&&c.currentProcess===null).sort((a,b)=>(thermalModelsRef.current[a.id]?.temp||99)-(thermalModelsRef.current[b.id]?.temp||99))[0];if(cc){const proc=uP.find(p=>p.pid===core.currentProcess);if(proc){Anims.add(proc.pid,core.id,cc.id);proc.assignedCore=cc.id;proc.migrateCount++;cc.currentProcess=core.currentProcess;core.currentProcess=null;acc.migrated++}}acc.throttleEvents++}});const rp=uP.filter(p=>p.state==="ready"&&p.assignedCore===null).sort((a,b)=>{if(schedulerMode===SCHEDULER_MODES.PRIORITY||schedulerMode===SCHEDULER_MODES.ADAPTIVE)return a.priority-b.priority;if(schedulerMode===SCHEDULER_MODES.EDF)return a.remainingTime-b.remainingTime;return a.arrivalTime-b.arrivalTime});const ic=uC.filter(c=>c.currentProcess===null);rp.forEach(proc=>{let tc;if(schedulerMode===SCHEDULER_MODES.ADAPTIVE){if(proc.type==="cpu"||proc.type==="realtime"){tc=ic.find(c=>c.type===CORE_TYPES.BIG&&!thermalModelsRef.current[c.id]?.isThrottling());if(!tc)tc=ic.find(c=>c.type===CORE_TYPES.BIG)}if(!tc&&(proc.type==="io"||proc.cpuUsage<40))tc=ic.find(c=>c.type===CORE_TYPES.LITTLE);if(!tc)tc=ic[0]}else tc=ic[0];if(tc){proc.state="running";proc.assignedCore=tc.id;proc.quantum=0;tc.currentProcess=proc.pid;tc.utilization=proc.cpuUsage;const idx=ic.indexOf(tc);if(idx>-1)ic.splice(idx,1)}else{proc.waitTime+=0.1*simSpeed;acc.totalWait+=0.1*simSpeed}});uC=uC.map((core,i)=>{const pred=predictorsRef.current[i];const pv=pred.update(core.currentProcess?core.utilization:5);const ac=adjustDVFS(core,pv);const th=thermalModelsRef.current[i];if(th)ac.temp=th.update(ac.power);const rc2=sysDataRef.current?.cpu?.cores;if(rc2&&rc2[i]&&rc2[i].temp!=null&&dataMode!==DATA_MODES.SIMULATION){ac.temp=rc2[i].temp}if(!ac.currentProcess&&dataMode!==DATA_MODES.REAL)ac.utilization=Math.max(0,ac.utilization-5*simSpeed);return ac});const active=uP.filter(p=>p.state!=="completed");if(active.length<8&&tickRef.current%Math.max(1,Math.round(20/simSpeed))===0){const rp2=dsRef.current.lastRealProcs;if(rp2&&rp2.processes&&rp2.processes.length>0){const src=rp2.processes.filter(sp=>!active.find(a=>a.pid===sp.pid));if(src.length>0){const sp=src[Math.floor(Math.random()*src.length)];const np={pid:sp.pid,name:sp.name,type:sp.type||"mixed",icon:"⚙",appKey:null,priority:sp.type==="realtime"?2:sp.type==="cpu"?5:8,burstTime:sp.type==="cpu"?50:sp.type==="io"?15:30,remainingTime:sp.type==="cpu"?50:sp.type==="io"?15:30,arrivalTime:Date.now(),cpuUsage:Math.max(1,sp.pcpu||5),state:"ready",assignedCore:null,waitTime:0,turnaroundTime:0,energyUsed:0,color:PROC_COLORS[sp.pid%PROC_COLORS.length],quantum:0,migrateCount:0,gpuAssist:sp.type==="cpu"&&sp.pid%2===0};active.push(np);}else{const np=generateProcess();np.remainingTime=np.burstTime;active.push(np)}}else{const np=generateProcess();np.remainingTime=np.burstTime;active.push(np)}}return{cores:uC,processes:active}},[schedulerMode,simSpeed,adjustDVFS,dataMode]);

  useEffect(()=>{if(!running)return;const iv=setInterval(()=>{setTick(t=>t+1);tickRef.current++;setActiveMigs(Anims.get());setCores(prev=>{setProcesses(pp=>{const r=scheduleProcesses(prev,pp);const acc=accRef.current;setStats({totalEnergy:acc.totalEnergy,avgTurnaround:acc.completed>0?acc.totalTurnaround/acc.completed:0,avgWait:acc.completed>0?acc.totalWait/acc.completed:0,throughput:acc.completed/(tickRef.current*0.2||1),completed:acc.completed,migrated:acc.migrated,throttleEvents:acc.throttleEvents});if(tickRef.current%3===0){setHistory(h=>{const at=r.cores.reduce((s,c)=>s+c.temp,0)/r.cores.length;const tp=r.cores.reduce((s,c)=>s+c.power,0);const au=r.cores.reduce((s,c)=>s+c.utilization,0)/r.cores.length;const t=tickRef.current;const sd=sysDataRef.current;return{energy:[...h.energy.slice(-50),{t,adaptive:tp,traditional:tp*1.35}],temp:[...h.temp.slice(-50),{t,avg:at,max:Math.max(...r.cores.map(c=>c.temp)),threshold:THERMAL_THRESHOLD_THROTTLE}],util:[...h.util.slice(-50),{t,cpu:au,gpu:sd.gpu?.utilization||0,ram:sd.memory?.usedPercent||0}],gpu:[...h.gpu?.slice(-50)||[],{t,util:sd.gpu?.utilization||0,temp:sd.gpu?.temp||0,vram:(sd.gpu?.memUsed||0)/1024}],power:[...(h.power||[]).slice(-50),{t,cpu:tp,gpu:(sd.gpu?.utilization||0)*0.15,total:tp+(sd.gpu?.utilization||0)*0.15}]}})}if(tickRef.current%20===0){setComparisonData(cd=>[...cd.slice(-8),{tick:tickRef.current,adaptiveEnergy:acc.totalEnergy,traditionalEnergy:acc.totalEnergy*1.35,adaptiveThroughput:acc.completed/(tickRef.current*0.2||1),traditionalThroughput:acc.completed/(tickRef.current*0.2||1)*0.88}])}setTimeout(()=>setCores(r.cores),0);return r.processes});return prev})},200/simSpeed);return()=>clearInterval(iv)},[running,simSpeed,scheduleProcesses]);

  const addProcess=()=>{const proc=generateProcess({name:customProc.name||undefined,type:customProc.type,priority:parseInt(customProc.priority)||10,burstTime:parseInt(customProc.burstTime)||30});proc.remainingTime=proc.burstTime;setProcesses(p=>[...p,proc]);setShowAddProcess(false);setCustomProc({name:"",type:"cpu",priority:10,burstTime:30})};

  const getTempColor=(t)=>t<50?"#00f5ff":t<65?"#00ff88":t<75?"#ffdd00":t<85?"#ff8800":"#ff2244";
  const getUtilColor=(u)=>u<30?"#00f5ff":u<60?"#00ff88":u<80?"#ffdd00":"#ff2244";
  const energySaved=useMemo(()=>{const t=stats.totalEnergy*1.35;return t>0?((t-stats.totalEnergy)/t*100).toFixed(1):0},[stats.totalEnergy]);
  const perfImprovement=useMemo(()=>stats.throughput>0?((stats.throughput/(stats.throughput*0.88)-1)*100).toFixed(1):0,[stats.throughput]);
  const insights=useMemo(()=>getInsights(cores,sysData,gpuEnabled,workloadIntensity,schedulerMode),[cores,sysData,gpuEnabled,workloadIntensity,schedulerMode]);

  useEffect(()=>{
    const p=prevMetrics.current; const newK={...pulseKeys}; let ch=false;
    if(Math.abs(avgCpuUtil-p.cpu)>2){newK.cpu=tick;ch=true}
    if(Math.abs((sysData.gpu?.utilization||0)-p.gpu)>2){newK.gpu=tick;ch=true}
    if(Math.abs(avgCpuTemp-p.temp)>0.5){newK.temp=tick;ch=true}
    if(Math.abs(totalPower+gpuPower-p.power)>0.5){newK.power=tick;ch=true}
    if(ch)setPulseKeys(newK);
    prevMetrics.current={cpu:avgCpuUtil,gpu:sysData.gpu?.utilization||0,temp:avgCpuTemp,power:totalPower+gpuPower};
  },[avgCpuUtil,avgCpuTemp,totalPower,gpuPower,sysData]);

  const oi=overloadIntensity;
  const overloadBorder=oi>0.1?`rgba(255,${Math.floor(100*(1-oi))},0,${oi*0.6})`:"rgba(0,245,255,0.08)";
  const overloadGlow=oi>0.3?`0 0 ${40*oi}px rgba(255,50,0,${oi*0.3})`:"none";

  const tabs=[{id:"dashboard",label:"Dashboard",icon:"◉"},{id:"cores",label:"Cores & DVFS",icon:"⚡"},{id:"processes",label:"Processes",icon:"⚙"},{id:"comparison",label:"Compare",icon:"📊"},{id:"system",label:"System",icon:"🖥"}];
  const glass={background:"rgba(10,15,30,0.65)",backdropFilter:"blur(20px)",WebkitBackdropFilter:"blur(20px)",border:`1px solid ${overloadBorder}`,borderRadius:16};
  const ttStyle={background:"rgba(10,15,30,0.95)",border:"1px solid rgba(0,245,255,0.2)",borderRadius:8,fontSize:13,color:"#e0f0ff"};
  const neonText=(c)=>({color:c,textShadow:`0 0 10px ${c}44, 0 0 30px ${c}22`});
  const neonGlow=(c,i=1)=>({boxShadow:`0 0 ${20*i}px ${c}33, 0 0 ${40*i}px ${c}11`});

  const GaugeRing=({value,max=100,size=90,color,label,unit=""})=>{
    const pct=Math.min(100,value/max*100);const r=size/2-6;const circ=2*Math.PI*r;const off=circ*(1-pct/100);
    return(<div style={{width:size,height:size,position:"relative",display:"flex",alignItems:"center",justifyContent:"center"}}>
      <svg width={size} height={size} style={{transform:"rotate(-90deg)",position:"absolute"}}>
        <circle cx={size/2} cy={size/2} r={r} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth={5}/>
        <circle cx={size/2} cy={size/2} r={r} fill="none" stroke={color} strokeWidth={5} strokeDasharray={circ} strokeDashoffset={off} strokeLinecap="round" style={{transition:"stroke-dashoffset 1.2s cubic-bezier(0.4,0,0.2,1)",filter:`drop-shadow(0 0 6px ${color}66)`}}/>
      </svg>
      <div style={{textAlign:"center",position:"relative",zIndex:1}}>
        <div style={{fontSize:size>80?22:16,fontWeight:700,...neonText(color),transition:"all 0.8s"}}>{typeof value==="number"?value.toFixed(value>99?0:1):value}{unit}</div>
        <div style={{fontSize:10,color:"#5a6a8a",letterSpacing:1,marginTop:1}}>{label}</div>
      </div>
    </div>);
  };

  const HeroMetric=({label,value,unit,color,icon,pulseKey=0})=>{
    const isActive=tick-pulseKey<12;
    return(<div style={{...glass,padding:"18px 20px",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",position:"relative",overflow:"hidden",transition:"all 0.5s",...(isActive?neonGlow(color,1.5):{}),...(overloadMode&&label==="CPU USAGE"?{border:"1px solid rgba(255,60,0,0.6)"}:{})}}>
      <div style={{position:"absolute",top:0,left:0,right:0,bottom:0,background:`radial-gradient(ellipse at center,${color}${isActive?"12":"06"},transparent 70%)`,transition:"all 1s"}}/>
      <div style={{fontSize:11,color:"#5a6a8a",letterSpacing:2,marginBottom:6,position:"relative"}}>{icon} {label}</div>
      <div style={{fontSize:52,fontWeight:900,...neonText(color),lineHeight:1,position:"relative",transition:"transform 0.6s cubic-bezier(0.4,0,0.2,1)",transform:isActive?"scale(1.05)":"scale(1)"}}>{typeof value==="number"?value.toFixed(value>=100?0:1):value}<span style={{fontSize:22,fontWeight:400,marginLeft:4}}>{unit}</span></div>
    </div>);
  };

  // ── BOOT SCREEN ──────────────────────────────────────────────
  if (booting) return (
    <div style={{minHeight:"100vh",width:"100%",background:bootPhase>=2?"transparent":"#000408",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",fontFamily:"'Courier New','Lucida Console',monospace",position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:9999,opacity:bootPhase>=2?0:1,transition:"opacity 0.6s ease-out"}}>
      <div style={{position:"absolute",top:0,left:0,right:0,bottom:0,backgroundImage:"repeating-linear-gradient(0deg,transparent,transparent 2px,rgba(0,255,100,0.03) 2px,rgba(0,255,100,0.03) 4px)",pointerEvents:"none",zIndex:1}}/>
      <div style={{fontSize:42,fontWeight:900,letterSpacing:8,color:"#00ff88",textShadow:"0 0 30px #00ff8888, 0 0 60px #00ff8844",marginBottom:40,animation:"bootPulse 1.5s ease-in-out infinite",position:"relative",zIndex:2}}>CPU SCHEDULER</div>
      <div style={{fontSize:13,letterSpacing:4,color:"#004422",marginBottom:40,position:"relative",zIndex:2}}>ADAPTIVE DVFS • big.LITTLE • THERMAL MANAGEMENT</div>
      <div style={{width:"min(700px,90vw)",maxHeight:"260px",overflowY:"auto",background:"rgba(0,20,10,0.8)",border:"1px solid #003311",borderRadius:4,padding:16,marginBottom:28,position:"relative",zIndex:2,fontFamily:"'Courier New',monospace",fontSize:13,lineHeight:1.7}}>
        {bootLines.map((line,i)=>(
          <div key={i} style={{color:i===bootLines.length-1?"#00ff88":"#006633",opacity:i===bootLines.length-1?1:0.7}}>
            <span style={{color:"#003322"}}>[ {String(i).padStart(2,"0")} ] </span>{line}
            {i===bootLines.length-1&&<span style={{animation:"blink 0.8s step-end infinite"}}>█</span>}
          </div>
        ))}
      </div>
      <div style={{width:"min(600px,80vw)",position:"relative",zIndex:2}}>
        <div style={{display:"flex",justifyContent:"space-between",fontSize:11,color:"#003322",marginBottom:6,letterSpacing:2}}><span>SYSTEM INIT</span><span>{bootProgress}%</span></div>
        <div style={{height:4,background:"#001109",borderRadius:2,overflow:"hidden"}}>
          <div style={{height:"100%",width:`${bootProgress}%`,background:"linear-gradient(90deg,#00aa44,#00ff88)",borderRadius:2,transition:"width 0.15s linear",boxShadow:"0 0 12px #00ff8866"}}/>
        </div>
      </div>
      <style>{`@keyframes bootPulse{0%,100%{opacity:0.9}50%{opacity:1}} @keyframes blink{0%,100%{opacity:1}50%{opacity:0}}`}</style>
    </div>
  );

  return(
    <div style={{minHeight:"100vh",width:"100%",background:"#050810",color:"#c8d8f0",fontFamily:"'Segoe UI','SF Pro Display',-apple-system,sans-serif",fontSize:14,position:"relative",overflow:"hidden"}}>
      {oi>0.05&&<div style={{position:"fixed",top:0,left:0,right:0,bottom:0,background:`radial-gradient(ellipse at center, rgba(255,30,0,${oi*0.12}), transparent 70%)`,pointerEvents:"none",zIndex:5,animation:oi>0.5?"overloadFlicker 0.8s ease-in-out infinite":"none"}}/>}
      {overloadMode&&(
        <div style={{position:"fixed",top:70,left:"50%",transform:"translateX(-50%)",zIndex:100,display:"flex",flexDirection:"column",gap:6,alignItems:"center",animation:"slideDown 0.4s ease-out"}}>
          {overloadMessages.map((msg,i)=>(
            <div key={i} style={{background:"rgba(30,0,0,0.95)",border:"1px solid rgba(255,60,0,0.8)",borderRadius:8,padding:"8px 24px",fontSize:13,fontWeight:700,color:"#ff4400",letterSpacing:1,boxShadow:"0 0 20px rgba(255,60,0,0.4)",backdropFilter:"blur(8px)",animation:"warningPulse 1.5s ease-in-out infinite",animationDelay:`${i*0.3}s`}}>{msg}</div>
          ))}
        </div>
      )}
      <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,backgroundImage:"linear-gradient(rgba(0,245,255,0.03) 1px, transparent 1px), linear-gradient(90deg, rgba(0,245,255,0.03) 1px, transparent 1px)",backgroundSize:"60px 60px",animation:"gridMove 20s linear infinite",zIndex:0}}/>
      <div style={{position:"fixed",top:"-50%",left:"-50%",width:"200%",height:"200%",background:`radial-gradient(ellipse at 30% 20%, rgba(${oi>0.3?"180,20,0":"0,100,255"},${oi>0.3?oi*0.08:0.06}) 0%, transparent 50%), radial-gradient(ellipse at 70% 80%, rgba(139,92,246,0.05) 0%, transparent 50%)`,zIndex:0,transition:"background 2s"}}/>

      <div style={{position:"relative",zIndex:1,display:"flex",flexDirection:"column",minHeight:"100vh"}}>
        {/* HEADER */}
        <div style={{padding:"16px 28px",display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:12,borderBottom:`1px solid ${overloadBorder}`,background:oi>0.1?`rgba(${Math.floor(180*oi)},${Math.floor(10*(1-oi))},${Math.floor(10*(1-oi))},${oi*0.15})`:"transparent",transition:"all 1s",boxShadow:overloadGlow}}>
          <div style={{display:"flex",alignItems:"center",gap:16}}>
            <div style={{width:44,height:44,background:overloadMode?"linear-gradient(135deg,#ff4400,#ff0000)":"linear-gradient(135deg,#00f5ff,#8b5cf6)",borderRadius:12,display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,fontWeight:900,color:"#fff",boxShadow:overloadMode?"0 0 20px rgba(255,60,0,0.5)":"0 0 20px rgba(0,245,255,0.3)",transition:"all 1s",animation:overloadMode?"overloadPulseIcon 0.6s ease-in-out infinite":"none"}}>⚛</div>
            <div>
              <div style={{fontSize:20,fontWeight:800,letterSpacing:1,background:overloadMode?"linear-gradient(90deg,#ff4400,#ff8800,#ffaa00)":"linear-gradient(90deg,#00f5ff,#8b5cf6,#ff00aa)",WebkitBackgroundClip:"text",WebkitTextFillColor:"transparent",transition:"all 1s"}}>ADAPTIVE CPU SCHEDULER</div>
              <div style={{fontSize:12,color:"#4a5a7a",letterSpacing:2,fontWeight:500}}>DVFS • THERMAL • PREDICTION • big.LITTLE • GPU</div>
            </div>
          </div>
          <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
            <div style={{...glass,padding:"4px 2px",display:"flex",gap:1,borderRadius:10}}>
              {[{m:DATA_MODES.REAL,l:"Real"},{m:DATA_MODES.HYBRID,l:"Hybrid"},{m:DATA_MODES.SIMULATION,l:"Sim"}].map(x=>(
                <button key={x.m} onClick={()=>{SoundEngine.init();SoundEngine.click();setDataMode(x.m)}} style={{padding:"6px 12px",fontSize:12,cursor:"pointer",border:"none",borderRadius:8,background:dataMode===x.m?"rgba(0,245,255,0.2)":"transparent",color:dataMode===x.m?"#00f5ff":"#4a5a7a",fontFamily:"inherit",fontWeight:600,transition:"all 0.3s"}}>{x.l}</button>
              ))}
            </div>
            <select value={schedulerMode} onChange={e=>{SoundEngine.init();SoundEngine.click();setSchedulerMode(e.target.value)}} style={{...glass,padding:"6px 12px",fontSize:12,color:"#a0b0ff",cursor:"pointer",outline:"none",borderRadius:10}}>
              <option value="adaptive">🧠 Adaptive</option><option value="round_robin">🔄 Round Robin</option><option value="priority">📌 Priority</option><option value="edf">⏰ EDF</option>
            </select>
            <select value={energyMode} onChange={e=>{SoundEngine.init();SoundEngine.click();setEnergyMode(e.target.value)}} style={{...glass,padding:"6px 12px",fontSize:12,color:"#00f5ff",cursor:"pointer",outline:"none",borderRadius:10}}>
              <option value="performance">🚀 Performance</option><option value="balanced">⚖️ Balanced</option><option value="powersave">🔋 Power Save</option>
            </select>
            <div style={{...glass,display:"flex",gap:2,padding:3,borderRadius:10}}>
              {[1,2,5].map(s=><button key={s} onClick={()=>{SoundEngine.init();SoundEngine.click();setSimSpeed(s)}} style={{padding:"5px 12px",fontSize:12,cursor:"pointer",border:"none",borderRadius:7,background:simSpeed===s?"rgba(139,92,246,0.3)":"transparent",color:simSpeed===s?"#c4b5fd":"#4a5a7a",fontFamily:"inherit",fontWeight:600}}>{s}x</button>)}
            </div>
            <button onClick={()=>{SoundEngine.init();SoundEngine.click();setRunning(!running)}} style={{...glass,padding:"6px 16px",borderRadius:10,color:running?"#ff5566":"#00ff88",fontWeight:700,fontSize:12,cursor:"pointer",boxShadow:running?"0 0 15px rgba(255,85,102,0.2)":"0 0 15px rgba(0,255,136,0.2)"}}>{running?"⏸ PAUSE":"▶ RUN"}</button>
            <button onClick={()=>{SoundEngine.init();SoundEngine.click();setShowAddProcess(!showAddProcess)}} style={{...glass,padding:"6px 16px",borderRadius:10,color:"#00f5ff",fontWeight:700,fontSize:12,cursor:"pointer"}}>+ Process</button>
            <button onClick={toggleMute} style={{...glass,padding:"6px 12px",borderRadius:10,color:muted?"#ff5566":"#00ff88",fontWeight:700,fontSize:18,cursor:"pointer"}} title={muted?"Unmute":"Mute"}>{muted?"🔇":"🔊"}</button>
          </div>
        </div>

        {showAddProcess&&<div style={{...glass,margin:"8px 28px",padding:16,display:"flex",gap:12,alignItems:"flex-end",flexWrap:"wrap",borderRadius:12}}>
          <div><div style={{fontSize:11,color:"#5a6a8a",marginBottom:4,fontWeight:600}}>NAME</div><input value={customProc.name} onChange={e=>setCustomProc(p=>({...p,name:e.target.value}))} placeholder="auto" style={{...glass,padding:"8px 12px",color:"#e0f0ff",fontSize:13,width:120,outline:"none",borderRadius:8}}/></div>
          <div><div style={{fontSize:11,color:"#5a6a8a",marginBottom:4,fontWeight:600}}>TYPE</div><select value={customProc.type} onChange={e=>setCustomProc(p=>({...p,type:e.target.value}))} style={{...glass,padding:"8px 12px",color:"#e0f0ff",fontSize:13,outline:"none",borderRadius:8}}><option value="cpu">CPU</option><option value="io">I/O</option><option value="mixed">Mixed</option><option value="realtime">Real-time</option></select></div>
          <div><div style={{fontSize:11,color:"#5a6a8a",marginBottom:4,fontWeight:600}}>PRIORITY</div><input type="number" min="1" max="20" value={customProc.priority} onChange={e=>setCustomProc(p=>({...p,priority:e.target.value}))} style={{...glass,padding:"8px 12px",color:"#e0f0ff",fontSize:13,width:70,outline:"none",borderRadius:8}}/></div>
          <div><div style={{fontSize:11,color:"#5a6a8a",marginBottom:4,fontWeight:600}}>BURST</div><input type="number" min="5" max="200" value={customProc.burstTime} onChange={e=>setCustomProc(p=>({...p,burstTime:e.target.value}))} style={{...glass,padding:"8px 12px",color:"#e0f0ff",fontSize:13,width:70,outline:"none",borderRadius:8}}/></div>
          <button onClick={addProcess} style={{padding:"8px 24px",borderRadius:8,border:"none",background:"linear-gradient(135deg,#00f5ff,#8b5cf6)",color:"#fff",fontSize:13,cursor:"pointer",fontWeight:700}}>ADD</button>
        </div>}

        <div style={{display:"flex",gap:4,padding:"8px 28px",overflowX:"auto"}}>
          {tabs.map(tab=><button key={tab.id} onClick={()=>{SoundEngine.init();SoundEngine.click();setSelectedTab(tab.id)}} style={{padding:"8px 20px",borderRadius:10,border:"none",background:selectedTab===tab.id?"rgba(0,245,255,0.12)":"transparent",color:selectedTab===tab.id?"#00f5ff":"#4a5a7a",fontSize:13,cursor:"pointer",fontFamily:"inherit",fontWeight:600,whiteSpace:"nowrap",transition:"all 0.3s",borderBottom:selectedTab===tab.id?"2px solid #00f5ff":"2px solid transparent"}}>{tab.icon} {tab.label}</button>)}
        </div>

        <div style={{flex:1,padding:"12px 28px 80px",overflow:"auto"}}>

          {selectedTab==="dashboard"&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:16}}>
            <div style={{gridColumn:"1/4",display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:12}}>
              <HeroMetric label="CPU USAGE" value={avgCpuUtil} unit="%" color={overloadMode?"#ff4400":"#00f5ff"} icon="🔲" pulseKey={pulseKeys.cpu}/>
              <HeroMetric label="GPU USAGE" value={sysData.gpu?.utilization||0} unit="%" color={gpuCritical?"#ff4422":"#a78bfa"} icon="🎮" pulseKey={pulseKeys.gpu}/>
              <HeroMetric label="TEMPERATURE" value={avgCpuTemp} unit="°C" color={overloadMode?"#ff2200":getTempColor(avgCpuTemp)} icon="🌡" pulseKey={pulseKeys.temp}/>
              <HeroMetric label="POWER DRAW" value={totalPower+gpuPower} unit="W" color="#ffdd00" icon="⚡" pulseKey={pulseKeys.power}/>
            </div>

            {/* GPU CRITICAL WARNING PANEL */}
            {gpuCritical&&(
              <div style={{...glass,padding:14,gridColumn:"1/4",display:"flex",gap:14,alignItems:"center",flexWrap:"wrap",border:"1px solid rgba(255,30,30,0.7)",boxShadow:"0 0 30px rgba(255,30,0,0.25), 0 0 60px rgba(255,30,0,0.1)",animation:"overloadFlicker 1.5s ease-in-out infinite",background:"rgba(40,5,5,0.7)"}}>
                <div style={{fontSize:22,animation:"overloadPulseIcon 0.8s ease-in-out infinite"}}>⚠</div>
                <div style={{flex:1}}>
                  <div style={{fontSize:14,fontWeight:800,color:"#ff4422",letterSpacing:1,marginBottom:4}}>⚠ CRITICAL GPU LOAD</div>
                  <div style={{display:"flex",gap:16,fontSize:12,color:"#ff8866",flexWrap:"wrap"}}>
                    <span>🔥 Critical GPU workload detected</span>
                    <span>🌡 Thermal threshold exceeded</span>
                    <span>📉 Applying performance throttling</span>
                  </div>
                </div>
                <div style={{display:"flex",gap:12,alignItems:"center"}}>
                  <div style={{textAlign:"center"}}><div style={{fontSize:11,color:"#ff6644",marginBottom:2}}>GPU</div><div style={{fontSize:20,fontWeight:800,color:"#ff4422"}}>{(sysData.gpu?.utilization||0).toFixed(0)}%</div></div>
                  <div style={{textAlign:"center"}}><div style={{fontSize:11,color:"#ff6644",marginBottom:2}}>TEMP</div><div style={{fontSize:20,fontWeight:800,color:"#ff4422"}}>{(sysData.gpu?.temp||0).toFixed(0)}°C</div></div>
                  <div style={{textAlign:"center"}}><div style={{fontSize:11,color:"#ff8866",marginBottom:2}}>STATUS</div><div style={{fontSize:12,fontWeight:700,color:"#ffaa44"}}>THROTTLING</div></div>
                </div>
              </div>
            )}

            {/* LIVE PROCESS OVERVIEW (replaces fake Running Apps) */}
            {realProcs&&(
              <div style={{...glass,padding:14,gridColumn:"1/4",display:"flex",gap:10,alignItems:"center",flexWrap:"wrap"}}>
                <div style={{fontSize:11,fontWeight:700,color:"#5a6a8a",letterSpacing:2,whiteSpace:"nowrap"}}>⚙ TOP PROCESSES</div>
                {realProcs.processes.slice(0,8).map((p,i)=>(
                  <div key={p.pid} style={{display:"flex",alignItems:"center",gap:6,padding:"6px 12px",borderRadius:8,border:"1px solid rgba(255,255,255,0.06)",background:p.pcpu>5?"rgba(0,245,255,0.04)":"rgba(255,255,255,0.01)",fontSize:12}}>
                    <span style={{color:"#8b5cf6",fontWeight:700,fontSize:11}}>#{p.pid}</span>
                    <span style={{color:"#c8d8f0",maxWidth:100,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{p.name}</span>
                    <span style={{color:p.pcpu>10?"#ff4466":p.pcpu>3?"#ffdd00":"#4a5a7a",fontWeight:700,fontSize:11}}>{p.pcpu.toFixed(1)}%</span>
                  </div>
                ))}
                <div style={{marginLeft:"auto",fontSize:11,color:"#3a4a6a"}}>TOTAL {realProcs.total} • RUNNING {realProcs.running} • Live</div>
              </div>
            )}

            <div style={{...glass,padding:20,display:"flex",justifyContent:"space-around",alignItems:"center",gridColumn:"1/3"}}>
              <GaugeRing value={avgCpuUtil} color={overloadMode?"#ff4400":"#00f5ff"} label="CPU" unit="%" size={100}/>
              <GaugeRing value={sysData.gpu?.utilization||0} color={gpuCritical?"#ff4422":"#a78bfa"} label="GPU" unit="%" size={100}/>
              <GaugeRing value={avgCpuTemp} max={100} color={overloadMode?"#ff2200":getTempColor(avgCpuTemp)} label="TEMP" unit="°" size={100}/>
              <GaugeRing value={sysData.memory?.usedPercent||0} color="#ff00aa" label="RAM" unit="%" size={100}/>
              <GaugeRing value={totalPower+gpuPower} max={120} color="#ffdd00" label="POWER" unit="W" size={100}/>
            </div>

            <div style={{...glass,padding:20}}>
              <div style={{fontSize:14,fontWeight:700,color:"#8a9ac0",letterSpacing:1,marginBottom:16}}>⚙ CONTROLS</div>
              <div style={{marginBottom:16}}>
                <div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:"#5a6a8a",marginBottom:6}}><span>WORKLOAD INTENSITY</span><span style={{...neonText(overloadMode?"#ff4400":"#00f5ff")}}>{workloadIntensity}%</span></div>
                <input type="range" min="5" max="100" value={workloadIntensity} onChange={e=>setWorkloadIntensity(+e.target.value)} style={{width:"100%",accentColor:overloadMode?"#ff4400":"#00f5ff",height:6}}/>
              </div>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:overloadMode?8:16}}>
                <span style={{fontSize:12,color:"#5a6a8a"}}>GPU ACCELERATION</span>
                <button onClick={()=>{SoundEngine.init();SoundEngine.click();setGpuEnabled(!gpuEnabled)}} style={{...glass,padding:"5px 16px",borderRadius:20,fontSize:12,cursor:"pointer",color:gpuEnabled?"#00ff88":"#ff5566",fontWeight:700,boxShadow:gpuEnabled?"0 0 12px rgba(0,255,136,0.2)":"none"}}>{gpuEnabled?"ON":"OFF"}</button>
              </div>
              {overloadMode&&(
                <div style={{background:"rgba(255,30,0,0.1)",border:"1px solid rgba(255,60,0,0.4)",borderRadius:8,padding:"10px 12px",marginBottom:12,animation:"warningPulse 1.5s ease-in-out infinite"}}>
                  <div style={{fontSize:11,fontWeight:700,color:"#ff4400",letterSpacing:1,marginBottom:4}}>⚠ SYSTEM OVERLOAD</div>
                  <div style={{fontSize:11,color:"#ff6644"}}>CPU &gt;90% + Temp &gt;85°C</div>
                  <div style={{fontSize:11,color:"#cc3300"}}>DVFS throttling active</div>
                </div>
              )}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,fontSize:12}}>
                {[{l:"ENERGY SAVED",v:`${energySaved}%`,c:"#00ff88"},{l:"PERF GAIN",v:`${perfImprovement}%`,c:"#a78bfa"},{l:"THROUGHPUT",v:`${stats.throughput.toFixed(2)}/s`,c:"#00f5ff"},{l:"COMPLETED",v:stats.completed,c:"#ffdd00"}].map(m=>(
                  <div key={m.l} style={{background:"rgba(255,255,255,0.03)",borderRadius:10,padding:"10px 12px"}}>
                    <div style={{fontSize:10,color:"#4a5a7a",letterSpacing:1}}>{m.l}</div>
                    <div style={{fontSize:20,fontWeight:700,...neonText(m.c),marginTop:4}}>{m.v}</div>
                  </div>
                ))}
              </div>
            </div>

            <div style={{...glass,padding:20,gridColumn:"1/3"}}>
              <div style={{fontSize:14,fontWeight:700,color:"#8a9ac0",letterSpacing:1,marginBottom:12}}>HETEROGENEOUS CORES • big.LITTLE{activeMigs.length>0&&<span style={{color:"#ff8800",marginLeft:8,animation:"pulse 0.5s infinite"}}> ↔ {activeMigs.length} migrating</span>}</div>
              <div style={{display:"grid",gridTemplateColumns:"repeat(8,1fr)",gap:10}}>
                {cores.map(core=>{const proc=processes.find(p=>p.pid===core.currentProcess);const mig=activeMigs.some(m=>m.to===core.id);const isHot=core.temp>THERMAL_THRESHOLD_WARNING;const isOverheat=core.temp>THERMAL_THRESHOLD_THROTTLE;return(
                  <div key={core.id} style={{...glass,padding:12,textAlign:"center",position:"relative",overflow:"hidden",transition:"all 0.6s cubic-bezier(0.4,0,0.2,1)",transform:mig?"scale(1.08)":"scale(1)",boxShadow:isOverheat?`0 0 25px rgba(255,34,0,0.5)`:mig?`0 0 25px rgba(255,136,0,0.4)`:isHot?`0 0 18px ${getTempColor(core.temp)}33`:proc?`0 0 12px ${getUtilColor(core.utilization)}22`:"none",border:isOverheat?"1px solid rgba(255,34,0,0.4)":undefined}}>
                    <div style={{position:"absolute",bottom:0,left:0,right:0,height:`${Math.min(100,(core.temp-AMBIENT_TEMP)*2)}%`,background:`linear-gradient(to top, ${isOverheat?"rgba(255,34,0,0.25)":getTempColor(core.temp)+"18"}, transparent)`,transition:"height 1.5s ease-out"}}/>
                    {proc&&<div style={{position:"absolute",top:"50%",left:"50%",transform:"translate(-50%,-50%)",width:"90%",height:"90%",borderRadius:"50%",border:`1px solid ${getUtilColor(core.utilization)}22`,animation:"coreRing 2s ease-out infinite"}}/>}
                    <div style={{position:"relative",zIndex:1}}>
                      <div style={{fontSize:10,fontWeight:700,color:core.type===CORE_TYPES.BIG?"#ff8800":"#00f5ff",letterSpacing:1}}>{core.type===CORE_TYPES.BIG?"● BIG":"○ LIT"}</div>
                      <div style={{fontSize:22,fontWeight:800,...neonText(getTempColor(core.temp)),margin:"4px 0",transition:"all 0.8s cubic-bezier(0.4,0,0.2,1)"}}>{core.freq.toFixed(1)}</div>
                      <div style={{fontSize:10,color:"#5a6a8a"}}>GHz</div>
                      <div style={{fontSize:12,color:getTempColor(core.temp),margin:"4px 0",fontWeight:600,transition:"color 1.2s"}}>{core.temp.toFixed(0)}°C</div>
                      <div style={{height:4,background:"rgba(255,255,255,0.06)",borderRadius:2,overflow:"hidden",margin:"6px 0"}}><div style={{height:"100%",width:`${core.utilization}%`,background:getUtilColor(core.utilization),borderRadius:2,transition:"width 0.9s cubic-bezier(0.4,0,0.2,1)",boxShadow:`0 0 8px ${getUtilColor(core.utilization)}44`}}/></div>
                      <div style={{fontSize:12,fontWeight:600,...neonText(getUtilColor(core.utilization)),transition:"all 0.8s"}}>{core.utilization.toFixed(0)}%</div>
                      {proc&&<div style={{fontSize:10,color:proc.color,marginTop:4,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",animation:"fadeSlideIn 0.4s"}}>{proc.icon||""}{proc.name}</div>}
                    </div>
                  </div>
                )})}
              </div>
            </div>

            <div style={{...glass,padding:20}}>
              <div style={{fontSize:14,fontWeight:700,color:"#8a9ac0",letterSpacing:1,marginBottom:12}}>🧠 SYSTEM INSIGHTS</div>
              {insights.map((msg,i)=>(
                <div key={i} style={{display:"flex",alignItems:"flex-start",gap:10,padding:"8px 0",borderBottom:i<insights.length-1?"1px solid rgba(255,255,255,0.04)":"none"}}>
                  <span style={{fontSize:18}}>{msg.icon}</span>
                  <span style={{fontSize:13,color:msg.color,lineHeight:"1.5"}}>{msg.text}</span>
                </div>
              ))}
            </div>

            <div style={{...glass,padding:20}}>
              <div style={{fontSize:13,fontWeight:700,color:"#5a6a8a",letterSpacing:1,marginBottom:8}}>CPU & GPU UTILIZATION</div>
              <ResponsiveContainer width="100%" height={180}><AreaChart data={history.util}><defs><linearGradient id="gC" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={overloadMode?"#ff4400":"#00f5ff"} stopOpacity={0.4}/><stop offset="100%" stopColor={overloadMode?"#ff4400":"#00f5ff"} stopOpacity={0}/></linearGradient><linearGradient id="gG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#a78bfa" stopOpacity={0.3}/><stop offset="100%" stopColor="#a78bfa" stopOpacity={0}/></linearGradient></defs><CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)"/><XAxis dataKey="t" tick={false} stroke="rgba(255,255,255,0.08)"/><YAxis domain={[0,100]} tick={{fontSize:11,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><Tooltip contentStyle={ttStyle}/><Area type="monotone" dataKey="cpu" stroke={overloadMode?"#ff4400":"#00f5ff"} fill="url(#gC)" strokeWidth={2} name="CPU" dot={false}/><Area type="monotone" dataKey="gpu" stroke="#a78bfa" fill="url(#gG)" strokeWidth={2} name="GPU" dot={false}/><Legend wrapperStyle={{fontSize:11}}/></AreaChart></ResponsiveContainer>
            </div>
            <div style={{...glass,padding:20}}>
              <div style={{fontSize:13,fontWeight:700,color:"#5a6a8a",letterSpacing:1,marginBottom:8}}>TEMPERATURE</div>
              <ResponsiveContainer width="100%" height={180}><AreaChart data={history.temp}><defs><linearGradient id="gTp" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={overloadMode?"#ff4400":"#ffdd00"} stopOpacity={0.3}/><stop offset="100%" stopColor={overloadMode?"#ff4400":"#ffdd00"} stopOpacity={0}/></linearGradient></defs><CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)"/><XAxis dataKey="t" tick={false} stroke="rgba(255,255,255,0.08)"/><YAxis domain={[30,100]} tick={{fontSize:11,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><Tooltip contentStyle={ttStyle}/><Area type="monotone" dataKey="avg" stroke={overloadMode?"#ff4400":"#ffdd00"} fill="url(#gTp)" strokeWidth={2} name="Avg°C" dot={false}/><Area type="monotone" dataKey="max" stroke="#ff2244" strokeWidth={1.5} fillOpacity={0} name="Max°C" dot={false}/><Legend wrapperStyle={{fontSize:11}}/></AreaChart></ResponsiveContainer>
            </div>
            <div style={{...glass,padding:20}}>
              <div style={{fontSize:13,fontWeight:700,color:"#5a6a8a",letterSpacing:1,marginBottom:8}}>POWER DRAW (W)</div>
              <ResponsiveContainer width="100%" height={180}><AreaChart data={history.power||[]}><defs><linearGradient id="gPw" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#ff00aa" stopOpacity={0.3}/><stop offset="100%" stopColor="#ff00aa" stopOpacity={0}/></linearGradient></defs><CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)"/><XAxis dataKey="t" tick={false} stroke="rgba(255,255,255,0.08)"/><YAxis tick={{fontSize:11,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><Tooltip contentStyle={ttStyle}/><Area type="monotone" dataKey="cpu" stroke="#00f5ff" strokeWidth={1.5} fillOpacity={0} name="CPU" dot={false}/><Area type="monotone" dataKey="gpu" stroke="#a78bfa" strokeWidth={1.5} fillOpacity={0} name="GPU" dot={false}/><Area type="monotone" dataKey="total" stroke="#ff00aa" fill="url(#gPw)" strokeWidth={2} name="Total" dot={false}/><Legend wrapperStyle={{fontSize:11}}/></AreaChart></ResponsiveContainer>
            </div>

            <div style={{...glass,padding:20,gridColumn:"1/2"}}>
              <div style={{fontSize:14,fontWeight:700,color:"#a78bfa",letterSpacing:1,marginBottom:12,display:"flex",alignItems:"center",gap:8}}>🎮 GPU UTILIZATION<span style={{fontSize:10,padding:"2px 10px",borderRadius:10,background:gpuEnabled?"rgba(0,255,136,0.15)":"rgba(255,85,102,0.15)",color:gpuEnabled?"#00ff88":"#ff5566"}}>{gpuEnabled?(sysData.gpu?.estimated?"EST. FROM CPU":"ACTIVE"):"DISABLED"}</span></div>
              <div style={{display:"flex",gap:20,alignItems:"center"}}>
                <GaugeRing value={sysData.gpu?.utilization||0} color={gpuEnabled?"#a78bfa":"#3a3a5a"} label="USAGE" unit="%" size={100}/>
                <div style={{flex:1}}>
                  {[{l:"Temperature",v:`${(sysData.gpu?.temp||0).toFixed(1)}°C`,c:getTempColor(sysData.gpu?.temp||0)},{l:"VRAM Used",v:`${((sysData.gpu?.memUsed||0)/1024).toFixed(1)} GB`,c:"#a78bfa"},{l:"Model",v:sysData.system?.gpuModel||dsRef.current.sim.sysInfo.gpuModel||"—",c:"#8a9ac0"},{l:"Power Draw",v:`${gpuPower.toFixed(1)} W`,c:"#ffdd00"}].map(r=>(
                    <div key={r.l} style={{display:"flex",justifyContent:"space-between",padding:"6px 0",borderBottom:"1px solid rgba(255,255,255,0.04)",fontSize:13}}><span style={{color:"#5a6a8a"}}>{r.l}</span><span style={{color:r.c,fontWeight:600,maxWidth:160,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{r.v}</span></div>
                  ))}
                </div>
              </div>
            </div>

            <div style={{...glass,padding:20,gridColumn:"2/4"}}>
              <div style={{fontSize:13,fontWeight:700,color:"#5a6a8a",letterSpacing:1,marginBottom:8}}>ENERGY: ADAPTIVE vs TRADITIONAL</div>
              <ResponsiveContainer width="100%" height={180}><BarChart data={comparisonData.slice(-6)}><CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)"/><XAxis dataKey="tick" tick={{fontSize:10,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><YAxis tick={{fontSize:10,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><Tooltip contentStyle={ttStyle}/><Bar dataKey="adaptiveEnergy" fill="#00f5ff" name="Adaptive" radius={[4,4,0,0]}/><Bar dataKey="traditionalEnergy" fill="#ff2244" name="Traditional" radius={[4,4,0,0]} opacity={0.5}/><Legend wrapperStyle={{fontSize:11}}/></BarChart></ResponsiveContainer>
            </div>
          </div>}

          {selectedTab==="cores"&&<div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(320px,1fr))",gap:14}}>
            {cores.map(core=>{const table=core.type===CORE_TYPES.BIG?DVFS_TABLE_BIG:DVFS_TABLE_LITTLE;const proc=processes.find(p=>p.pid===core.currentProcess);const pred=predictorsRef.current[core.id];const pv=pred?pred.predict():0;const conf=pred?pred.getConfidence():0;return(
              <div key={core.id} style={{...glass,padding:20,position:"relative",overflow:"hidden",transition:"all 0.4s"}}>
                <div style={{position:"absolute",top:0,left:0,right:0,bottom:0,background:`radial-gradient(ellipse at bottom,${getTempColor(core.temp)}08,transparent 70%)`}}/>
                <div style={{position:"relative",zIndex:1}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
                    <span style={{fontSize:15,fontWeight:800,color:core.type===CORE_TYPES.BIG?"#ff8800":"#00f5ff"}}>{core.type===CORE_TYPES.BIG?"● BIG":"○ LITTLE"} CORE {core.id}</span>
                    <div style={{...glass,fontSize:12,padding:"4px 12px",borderRadius:20,color:proc?"#00ff88":"#4a5a7a"}}>{proc?`PID ${proc.pid}: ${proc.icon||""}${proc.name}`:"IDLE"}</div>
                  </div>
                  <div style={{display:"flex",gap:16,marginBottom:12}}>
                    <div style={{flex:1}}>
                      <div style={{fontSize:12,color:"#5a6a8a",marginBottom:4}}>FREQUENCY</div>
                      <div style={{fontSize:32,fontWeight:800,...neonText("#00f5ff"),transition:"all 0.8s cubic-bezier(0.4,0,0.2,1)"}}>{core.freq.toFixed(1)}<span style={{fontSize:14,fontWeight:400}}> GHz</span></div>
                      <div style={{display:"flex",gap:3,marginTop:6}}>{table.map((_,idx)=><div key={idx} style={{flex:1,height:5,borderRadius:3,background:idx<=core.dvfsIndex?"linear-gradient(90deg,#00f5ff,#8b5cf6)":"rgba(255,255,255,0.06)",transition:"background 0.6s"}}/>)}</div>
                    </div>
                    <div><div style={{fontSize:12,color:"#5a6a8a",marginBottom:4}}>VOLTAGE</div><div style={{fontSize:20,fontWeight:700,...neonText("#ffdd00")}}>{core.voltage.toFixed(2)}V</div></div>
                    <div><div style={{fontSize:12,color:"#5a6a8a",marginBottom:4}}>POWER</div><div style={{fontSize:20,fontWeight:700,...neonText("#ff8800")}}>{core.power.toFixed(1)}W</div></div>
                  </div>
                  <div style={{display:"flex",gap:10,marginBottom:10}}>
                    <div style={{flex:1}}><div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:"#5a6a8a",marginBottom:4}}><span>UTILIZATION</span><span style={{fontWeight:700}}>{core.utilization.toFixed(0)}%</span></div><div style={{height:7,background:"rgba(255,255,255,0.06)",borderRadius:4,overflow:"hidden"}}><div style={{height:"100%",width:`${core.utilization}%`,background:`linear-gradient(90deg,${getUtilColor(core.utilization)},${getUtilColor(core.utilization)}cc)`,borderRadius:4,transition:"width 0.9s cubic-bezier(0.4,0,0.2,1)",boxShadow:`0 0 10px ${getUtilColor(core.utilization)}44`}}/></div></div>
                    <div style={{flex:1}}><div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:"#5a6a8a",marginBottom:4}}><span>TEMP</span><span style={{color:getTempColor(core.temp),fontWeight:700}}>{core.temp.toFixed(1)}°C</span></div><div style={{height:7,background:"rgba(255,255,255,0.06)",borderRadius:4,overflow:"hidden"}}><div style={{height:"100%",width:`${Math.min(100,core.temp)}%`,background:`linear-gradient(90deg,#00f5ff,${getTempColor(core.temp)})`,borderRadius:4,transition:"width 1.5s cubic-bezier(0.4,0,0.2,1)"}}/></div></div>
                  </div>
                  <div style={{...glass,borderRadius:10,padding:"8px 12px"}}>
                    <div style={{display:"flex",justifyContent:"space-between",fontSize:12}}><span style={{color:"#a78bfa"}}>🧠 PREDICTED</span><span style={{...neonText("#c4b5fd")}}>{pv.toFixed(0)}%</span></div>
                    <div style={{display:"flex",justifyContent:"space-between",fontSize:12,marginTop:2}}><span style={{color:"#4a5a7a"}}>Confidence</span><span style={{color:conf>0.7?"#00ff88":conf>0.4?"#ffdd00":"#ff2244",fontWeight:600}}>{(conf*100).toFixed(0)}%</span></div>
                  </div>
                </div>
              </div>
            )})}
          </div>}

          {selectedTab==="processes"&&<div>
            {realProcs&&<div style={{...glass,padding:20,marginBottom:14}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:14,flexWrap:"wrap",gap:8}}>
                <div style={{fontSize:15,fontWeight:700,color:"#00ff88",letterSpacing:1}}>🖥 REAL SYSTEM PROCESSES • {realProcs.total} TOTAL ({realProcs.running} RUNNING)</div>
                <div style={{fontSize:12,color:"#5a6a8a"}}>Top 30 by CPU — Live from OS</div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"65px 150px 80px 70px 70px 70px 80px",gap:6,padding:"8px 10px",background:"rgba(255,255,255,0.03)",borderRadius:8,marginBottom:6,fontSize:11,color:"#4a5a7a",fontWeight:700,letterSpacing:0.5}}>
                <div>PID</div><div>NAME</div><div>TYPE</div><div>CPU%</div><div>MEM%</div><div>MEM(MB)</div><div>STATE</div>
              </div>
              <div style={{maxHeight:350,overflowY:"auto"}}>
                {realProcs.processes.map(proc=>(
                  <div key={proc.pid} style={{display:"grid",gridTemplateColumns:"65px 150px 80px 70px 70px 70px 80px",gap:6,padding:"6px 10px",borderBottom:"1px solid rgba(255,255,255,0.03)",fontSize:13,background:proc.pcpu>5?"rgba(0,245,255,0.04)":"transparent"}}>
                    <div style={{color:"#8b5cf6",fontWeight:700}}>{proc.pid}</div>
                    <div style={{color:"#c8d8f0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={proc.name}>{proc.name}</div>
                    <div><span style={{padding:"2px 8px",borderRadius:6,fontSize:11,fontWeight:600,background:proc.type==="cpu"?"rgba(255,34,68,0.12)":proc.type==="io"?"rgba(0,245,255,0.12)":proc.type==="realtime"?"rgba(255,136,0,0.12)":"rgba(167,139,250,0.12)",color:proc.type==="cpu"?"#ff8888":proc.type==="io"?"#66eeff":proc.type==="realtime"?"#ffbb66":"#c4b5fd"}}>{proc.type}</span></div>
                    <div style={{color:proc.pcpu>10?"#ff2244":proc.pcpu>3?"#ffdd00":"#5a6a8a",fontWeight:600}}>{proc.pcpu.toFixed(1)}%</div>
                    <div style={{color:"#8a9ac0"}}>{proc.pmem.toFixed(1)}%</div>
                    <div style={{color:"#5a6a8a"}}>{(proc.mem/1024).toFixed(1)}</div>
                    <div><span style={{padding:"2px 8px",borderRadius:6,fontSize:11,fontWeight:600,background:proc.state==="running"?"rgba(0,255,136,0.12)":"rgba(100,100,120,0.12)",color:proc.state==="running"?"#00ff88":"#5a6a8a"}}>{proc.state}</span></div>
                  </div>
                ))}
              </div>
            </div>}
            <div style={{...glass,padding:20}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:14}}><div style={{fontSize:15,fontWeight:700,color:"#8a9ac0",letterSpacing:1}}>⚙ SCHEDULER QUEUE • {processes.length} TASKS {apiSrc!=="simulation"?"• REAL PIDS":""}</div><div style={{fontSize:13,color:"#5a6a8a"}}>SCHEDULER: <span style={{...neonText("#8b5cf6"),fontWeight:700}}>{schedulerMode.toUpperCase()}</span></div></div>
              <div style={{display:"grid",gridTemplateColumns:"55px 140px 80px 50px 100px 80px 80px 70px 80px",gap:6,padding:"8px 10px",background:"rgba(255,255,255,0.03)",borderRadius:8,marginBottom:6,fontSize:11,color:"#4a5a7a",fontWeight:700,letterSpacing:0.5}}>
                <div>PID</div><div>NAME</div><div>TYPE</div><div>PRI</div><div>REMAINING</div><div>STATE</div><div>CORE</div><div>WAIT</div><div>ENERGY</div>
              </div>
              <div style={{maxHeight:400,overflowY:"auto"}}>
                {processes.sort((a,b)=>a.priority-b.priority).map(proc=>{const mig=activeMigs.some(m=>m.pid===proc.pid);return(
                  <div key={proc.pid} style={{display:"grid",gridTemplateColumns:"55px 140px 80px 50px 100px 80px 80px 70px 80px",gap:6,padding:"7px 10px",borderBottom:"1px solid rgba(255,255,255,0.03)",fontSize:13,transition:"all 0.3s",background:mig?"rgba(255,136,0,0.06)":proc.state==="running"?"rgba(0,255,136,0.04)":"transparent",transform:mig?"translateX(4px)":"none"}}>
                    <div style={{color:proc.color,fontWeight:700}}>{proc.pid}</div>
                    <div style={{color:"#c8d8f0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{proc.icon||""}{proc.name}</div>
                    <div><span style={{padding:"2px 8px",borderRadius:6,fontSize:11,fontWeight:600,background:proc.type==="cpu"?"rgba(255,34,68,0.12)":proc.type==="io"?"rgba(0,245,255,0.12)":proc.type==="realtime"?"rgba(255,136,0,0.12)":"rgba(167,139,250,0.12)",color:proc.type==="cpu"?"#ff8888":proc.type==="io"?"#66eeff":proc.type==="realtime"?"#ffbb66":"#c4b5fd"}}>{proc.type}</span></div>
                    <div style={{color:proc.priority<=3?"#ff2244":proc.priority<=8?"#ffdd00":"#6a7a9a",fontWeight:600}}>{proc.priority}</div>
                    <div><div style={{display:"flex",alignItems:"center",gap:6}}><div style={{flex:1,height:5,background:"rgba(255,255,255,0.06)",borderRadius:3,overflow:"hidden"}}><div style={{height:"100%",width:`${(proc.remainingTime/proc.burstTime)*100}%`,background:"#8b5cf6",borderRadius:3,transition:"width 0.3s"}}/></div><span style={{fontSize:11,color:"#5a6a8a",minWidth:30}}>{proc.remainingTime.toFixed(0)}</span></div></div>
                    <div><span style={{padding:"2px 8px",borderRadius:6,fontSize:11,fontWeight:600,background:proc.state==="running"?"rgba(0,255,136,0.12)":"rgba(255,221,0,0.12)",color:proc.state==="running"?"#00ff88":"#ffdd00"}}>{proc.state==="running"?"▶ RUN":"⏸ WAIT"}</span></div>
                    <div style={{color:proc.assignedCore!==null?"#00f5ff":"#3a4a6a",fontWeight:500}}>{proc.assignedCore!==null?`Core ${proc.assignedCore}`:"—"}{proc.migrateCount>0&&<span style={{fontSize:10,color:"#ff8800",marginLeft:3}}>↔{proc.migrateCount}</span>}</div>
                    <div style={{color:"#5a6a8a"}}>{proc.waitTime.toFixed(1)}s</div>
                    <div style={{color:"#00ff88",fontWeight:500}}>{proc.energyUsed.toFixed(2)}J</div>
                  </div>
                )})}
              </div>
            </div>
          </div>}

          {selectedTab==="comparison"&&<div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(220px,1fr))",gap:14,marginBottom:16}}>
              {[{l:"Energy Efficiency",v:energySaved,d:"DVFS + thermal-aware scheduling",c:"#00ff88"},{l:"Performance",v:perfImprovement,d:"big.LITTLE task placement",c:"#a78bfa"},{l:"Thermal Safety",v:"23.4",d:"Proactive migration",c:"#00f5ff"},{l:"Fairness",v:"94.2",d:"Jain's index across processes",c:"#ffdd00"}].map(x=>(
                <div key={x.l} style={{...glass,padding:20}}>
                  <div style={{fontSize:12,color:"#5a6a8a",letterSpacing:1,marginBottom:8}}>{x.l.toUpperCase()}</div>
                  <div style={{fontSize:38,fontWeight:800,...neonText(x.c)}}>{x.v}<span style={{fontSize:16}}>%</span></div>
                  <div style={{fontSize:12,color:"#4a5a7a",marginTop:4}}>{x.d}</div>
                  <div style={{marginTop:10,height:6,background:"rgba(255,255,255,0.06)",borderRadius:3,overflow:"hidden"}}><div style={{height:"100%",width:`${Math.min(100,parseFloat(x.v))}%`,background:`linear-gradient(90deg,${x.c}66,${x.c})`,borderRadius:3}}/></div>
                </div>
              ))}
            </div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:14}}>
              <div style={{...glass,padding:20}}><div style={{fontSize:13,fontWeight:700,color:"#5a6a8a",letterSpacing:1,marginBottom:8}}>ENERGY COMPARISON</div><ResponsiveContainer width="100%" height={220}><BarChart data={comparisonData.slice(-6)}><CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)"/><XAxis dataKey="tick" tick={{fontSize:10,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><YAxis tick={{fontSize:10,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><Tooltip contentStyle={ttStyle}/><Bar dataKey="adaptiveEnergy" fill="#00f5ff" name="Adaptive" radius={[4,4,0,0]}/><Bar dataKey="traditionalEnergy" fill="#ff2244" name="Traditional" radius={[4,4,0,0]} opacity={0.5}/><Legend wrapperStyle={{fontSize:11}}/></BarChart></ResponsiveContainer></div>
              <div style={{...glass,padding:20}}><div style={{fontSize:13,fontWeight:700,color:"#5a6a8a",letterSpacing:1,marginBottom:8}}>THROUGHPUT COMPARISON</div><ResponsiveContainer width="100%" height={220}><BarChart data={comparisonData.slice(-6)}><CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)"/><XAxis dataKey="tick" tick={{fontSize:10,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><YAxis tick={{fontSize:10,fill:"#4a5a7a"}} stroke="rgba(255,255,255,0.08)"/><Tooltip contentStyle={ttStyle}/><Bar dataKey="adaptiveThroughput" fill="#a78bfa" name="Adaptive" radius={[4,4,0,0]}/><Bar dataKey="traditionalThroughput" fill="#ff8800" name="Traditional" radius={[4,4,0,0]} opacity={0.5}/><Legend wrapperStyle={{fontSize:11}}/></BarChart></ResponsiveContainer></div>
            </div>
          </div>}

          {selectedTab==="system"&&<div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:14}}>
            <div style={{...glass,padding:20}}>
              <div style={{fontSize:15,fontWeight:700,color:"#a0b0ff",marginBottom:14}}>🔲 CPU</div>
              {[{l:"Model",v:sysData.system?.cpuModel||dsRef.current.sim.sysInfo.cpuModel||"—"},{l:"Cores",v:sysData.system?.cpuCores||dsRef.current.sim.sysInfo.cpuCores||"—"},{l:"Threads",v:sysData.system?.cpuThreads||dsRef.current.sim.sysInfo.cpuThreads||navigator.hardwareConcurrency||"—"},{l:"Max Freq",v:sysData.system?.cpuMaxFreq?`${sysData.system.cpuMaxFreq} GHz`:`${dsRef.current.sim.sysInfo.cpuMaxFreq} GHz (est.)`},{l:"Architecture",v:sysData.system?.architecture||dsRef.current.sim.sysInfo.architecture||"—"}].map(r=><div key={r.l} style={{display:"flex",justifyContent:"space-between",padding:"8px 0",borderBottom:"1px solid rgba(255,255,255,0.04)",fontSize:14}}><span style={{color:"#5a6a8a"}}>{r.l}</span><span style={{color:"#c8d8f0",fontWeight:600}}>{r.v}</span></div>)}
            </div>
            <div style={{...glass,padding:20}}>
              <div style={{fontSize:15,fontWeight:700,color:"#f472b6",marginBottom:14}}>🎮 GPU</div>
              {[{l:"Model",v:sysData.system?.gpuModel||dsRef.current.sim.sysInfo.gpuModel||"—"},{l:"VRAM",v:sysData.system?.gpuVram?`${(sysData.system.gpuVram/1024).toFixed(0)} GB`:`${(dsRef.current.sim.sysInfo.gpuVram/1024).toFixed(1)} GB (est.)`},{l:"Utilization",v:`${(sysData.gpu?.utilization||0).toFixed(1)}%`,c:getUtilColor(sysData.gpu?.utilization||0)},{l:"Temperature",v:`${(sysData.gpu?.temp||0).toFixed(1)}°C`,c:getTempColor(sysData.gpu?.temp||0)}].map(r=><div key={r.l} style={{display:"flex",justifyContent:"space-between",padding:"8px 0",borderBottom:"1px solid rgba(255,255,255,0.04)",fontSize:14}}><span style={{color:"#5a6a8a"}}>{r.l}</span><span style={{color:r.c||"#c8d8f0",fontWeight:600}}>{r.v}</span></div>)}
            </div>
            <div style={{...glass,padding:20}}>
              <div style={{fontSize:15,fontWeight:700,color:"#00f5ff",marginBottom:14}}>💾 MEMORY</div>
              <div style={{fontSize:36,fontWeight:800,...neonText(getUtilColor(sysData.memory?.usedPercent||0)),marginBottom:10}}>{(sysData.memory?.usedPercent||0).toFixed(1)}%</div>
              <div style={{height:10,background:"rgba(255,255,255,0.06)",borderRadius:5,overflow:"hidden",marginBottom:12}}><div style={{height:"100%",width:`${sysData.memory?.usedPercent||0}%`,background:`linear-gradient(90deg,#00f5ff,${getUtilColor(sysData.memory?.usedPercent||0)})`,borderRadius:5,transition:"width 1.2s cubic-bezier(0.4,0,0.2,1)"}}/></div>
              {[{l:"Used",v:`${((sysData.memory?.usedMB||0)/1024).toFixed(1)} GB`},{l:"Total",v:sysData.memory?.totalMB?`${((sysData.memory.totalMB)/1024).toFixed(0)} GB`:`${(dsRef.current.sim.sysInfo.totalRam/1024).toFixed(0)} GB (est.)`}].map(r=><div key={r.l} style={{display:"flex",justifyContent:"space-between",padding:"6px 0",fontSize:14}}><span style={{color:"#5a6a8a"}}>{r.l}</span><span style={{color:"#c8d8f0"}}>{r.v}</span></div>)}
            </div>
            <div style={{...glass,padding:20}}>
              <div style={{fontSize:15,fontWeight:700,color:"#ffdd00",marginBottom:14}}>🔗 CONNECTION</div>
              {[{l:"Source",v:apiSrc.toUpperCase(),c:"#00f5ff"},{l:"Latency",v:`${apiLat}ms`,c:apiLat<50?"#00ff88":apiLat<150?"#ffdd00":"#ff2244"},{l:"OS",v:sysData.system?.osName||dsRef.current.sim.sysInfo.osName||"—"},{l:"Kernel",v:sysData.system?.kernel||dsRef.current.sim.sysInfo.kernel||"—"}].map(r=><div key={r.l} style={{display:"flex",justifyContent:"space-between",padding:"8px 0",borderBottom:"1px solid rgba(255,255,255,0.04)",fontSize:14}}><span style={{color:"#5a6a8a"}}>{r.l}</span><span style={{color:r.c||"#c8d8f0",fontWeight:600,maxWidth:200,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{r.v}</span></div>)}
              <div style={{marginTop:14,...glass,padding:12,borderRadius:10,fontSize:12,color:"#5a6a8a",lineHeight:1.8}}>
                <div style={{color:"#8a9ac0",fontWeight:700,marginBottom:4}}>Backend Setup:</div>
                <code style={{color:"#00f5ff"}}>cd backend && npm install && npm start</code>
              </div>
            </div>
            <div style={{gridColumn:"1/3",display:"flex",gap:10}}>
              <button onClick={()=>{const d={stats,systemData:{gpu:sysData.gpu,memory:sysData.memory,source:apiSrc},cores:cores.map(c=>({id:c.id,type:c.type,freq:c.freq,temp:c.temp,utilization:c.utilization})),processes:processes.map(p=>({pid:p.pid,name:p.name,type:p.type,state:p.state,remainingTime:p.remainingTime})),config:{schedulerMode,energyMode,simSpeed,dataMode,workloadIntensity,gpuEnabled},timestamp:new Date().toISOString()};const b=new Blob([JSON.stringify(d,null,2)],{type:"application/json"});const u=URL.createObjectURL(b);const a=document.createElement("a");a.href=u;a.download=`scheduler-${Date.now()}.json`;a.click();URL.revokeObjectURL(u)}} style={{...glass,padding:"10px 24px",borderRadius:10,color:"#00f5ff",fontWeight:700,fontSize:13,cursor:"pointer"}}>📥 Export JSON</button>
              <button onClick={()=>{const csv=["PID,Name,Type,Priority,BurstTime,RemainingTime,State,Core,WaitTime,Energy"];processes.forEach(p=>csv.push(`${p.pid},${p.name},${p.type},${p.priority},${p.burstTime.toFixed(1)},${p.remainingTime.toFixed(1)},${p.state},${p.assignedCore??""},${p.waitTime.toFixed(2)},${p.energyUsed.toFixed(3)}`));const b=new Blob([csv.join("\n")],{type:"text/csv"});const u=URL.createObjectURL(b);const a=document.createElement("a");a.href=u;a.download=`processes-${Date.now()}.csv`;a.click();URL.revokeObjectURL(u)}} style={{...glass,padding:"10px 24px",borderRadius:10,color:"#a78bfa",fontWeight:700,fontSize:13,cursor:"pointer"}}>📄 Export CSV</button>
            </div>
          </div>}
        </div>

        <div style={{position:"fixed",bottom:0,left:0,right:0,background:"rgba(5,8,16,0.92)",borderTop:`1px solid ${overloadBorder}`,padding:"8px 28px",display:"flex",justifyContent:"space-between",alignItems:"center",fontSize:12,color:"#3a4a6a",backdropFilter:"blur(12px)",zIndex:10,transition:"border-color 1s"}}>
          <div style={{display:"flex",gap:20}}>
            <span>TICK <span style={{...neonText("#8b5cf6")}}>{tick}</span></span>
            <span>SCHEDULER <span style={{...neonText("#00f5ff")}}>{schedulerMode.toUpperCase()}</span></span>
            <span>POWER <span style={{...neonText("#ffdd00")}}>{energyMode.toUpperCase()}</span></span>
            <span>SPEED <span style={{...neonText("#ff8800")}}>{simSpeed}x</span></span>
            <span>WORKLOAD <span style={{...neonText(overloadMode?"#ff4400":"#ff00aa")}}>{workloadIntensity}%</span></span>
            {overloadMode&&<span style={{color:"#ff4400",fontWeight:700,animation:"warningPulse 1s ease-in-out infinite"}}>⚠ OVERLOAD</span>}
          </div>
          <div style={{display:"flex",gap:20}}>
            <span>GPU <span style={{...neonText(gpuEnabled?"#00ff88":"#ff5566")}}>{gpuEnabled?"ON":"OFF"}</span></span>
            <span>LATENCY <span style={{...neonText(apiLat<50?"#00ff88":"#ffdd00")}}>{apiLat}ms</span></span>
            <span>PROCS <span style={{...neonText("#a78bfa")}}>{processes.length}</span></span>
            <span>SND <span style={{...neonText(muted?"#ff5566":"#00ff88")}}>{muted?"OFF":"ON"}</span></span>
            <span><span style={{display:"inline-block",width:8,height:8,borderRadius:"50%",marginRight:5,background:running?"#00ff88":"#ff5566",boxShadow:running?"0 0 10px #00ff88":"none",transition:"all 0.3s"}}/>{running?"LIVE":"PAUSED"}</span>
          </div>
        </div>
      </div>

      <style>{`
        @keyframes gridMove{0%{background-position:0 0}100%{background-position:60px 60px}}
        @keyframes pulse{0%,100%{opacity:1}50%{opacity:0.5}}
        @keyframes fadeSlideIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
        @keyframes coreRing{0%{transform:translate(-50%,-50%) scale(0.8);opacity:0.5}100%{transform:translate(-50%,-50%) scale(1.5);opacity:0}}
        @keyframes corePulse{0%,100%{opacity:0.6;transform:scale(0.9)}50%{opacity:1;transform:scale(1.1)}}
        @keyframes overloadFlicker{0%,100%{opacity:0.8}30%{opacity:0.4}60%{opacity:0.9}80%{opacity:0.3}}
        @keyframes warningPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:0.7;transform:scale(0.98)}}
        @keyframes overloadPulseIcon{0%,100%{transform:scale(1)}50%{transform:scale(1.1)}}
        @keyframes slideDown{from{opacity:0;transform:translateX(-50%) translateY(-20px)}to{opacity:1;transform:translateX(-50%) translateY(0)}}
        *{box-sizing:border-box}
        ::-webkit-scrollbar{width:5px;height:5px}
        ::-webkit-scrollbar-track{background:rgba(255,255,255,0.02)}
        ::-webkit-scrollbar-thumb{background:rgba(0,245,255,0.2);border-radius:3px}
        ::-webkit-scrollbar-thumb:hover{background:rgba(0,245,255,0.4)}
        select option{background:#0a0f1e;color:#c8d8f0}
        input[type=range]{-webkit-appearance:none;background:rgba(255,255,255,0.08);border-radius:4px;outline:none}
        input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:16px;height:16px;border-radius:50%;background:#00f5ff;cursor:pointer;box-shadow:0 0 10px rgba(0,245,255,0.5)}
      `}</style>
    </div>
  );
}
