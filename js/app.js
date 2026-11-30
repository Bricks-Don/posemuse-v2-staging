import { clampOverlay, filterPoses, resolveSavedMirror, buildShootQueue } from "./core.js";
import {
  loadPoseDetector,
  smoothLandmarks,
  visible,
  computeSnap,
  framingHint,
  makeSteadyTracker,
  autoCaptureReady,
  hipsMoved,
  hipFraction,
  seatOffset,
  videoCropRect,
  mapToStage,
  POSE_CONNECTIONS,
  scanScene,
  suggestPoses,
  createCycler,
} from "./pose.js";

const $ = (s) => document.querySelector(s);
const grid = $("#poseGrid");
let poses = [], coaching = {}, activeCategory = "all", activeLocation = "all", selectedPose = null;
let stream = null, facing = "environment", mirrored = false, mirrorDeliberate = false, timerSeconds = 0, timerInterval = null, cueFadeTimer = null;
let cameraStartToken = 0, cameraRestartAt = 0, cameraRestartPromise = null, cameraWatch = null, savedRecentlyUntil = 0, cameraRevives = 0;
let blackStrikes = 0, lastBrightness = -1;
let overlayOffsetX = 0, overlayOffsetY = 0, activePointers = new Map(), pinchStartDistance = 0, pinchStartScale = 1, dragStart = null;
let poseDetector = null, poseLoopToken = 0, poseLandmarks = null, poseSmooth = null, poseStats = { avgMs: 0 };
let poseLoadFailed = false;
let guideOn = false, hintsOn = true, liteMode = false;
let steadyShutter = false, steadyPauseUntil = 0, steadyCheck = makeSteadyTracker(1300, 0.008);
let steadyNeedsMove = false, steadyLastHip = null;
let seatMode = false, seatPlacedY = null;
const seatHipCache = new Map();
let scanPlan = null, scanCycler = null, mannequinMode = "snap";
let hintShown = null, hintSince = 0, hintClearSince = 0;
const overlayBoundsCache = new Map();
const favoritesKey = "posemuse-v2-favorites";
let favorites = new Set(JSON.parse(localStorage.getItem(favoritesKey) || "[]"));
const shootKey = "posemuse-v2-shootlist";
let shootList = [];
try { const saved = JSON.parse(localStorage.getItem(shootKey) || "[]"); if (Array.isArray(saved)) shootList = saved; } catch (err) { shootList = []; }
let shootMode = false, shootIndex = 0, shootQueuePoses = [];
const categoryNames = {standing:"Standing",seated:"Seated","half-body":"Half body",selfie:"Selfie"};
function saveFavorites(){localStorage.setItem(favoritesKey,JSON.stringify([...favorites]));}
function render(){
  const filtered = filterPoses(poses, { category: activeCategory, setting: activeLocation }, favorites);
  $("#poseCount").textContent = `${filtered.length} ${filtered.length===1?"pose":"poses"}`;
  const countEl=$("#shootCount");
  if(countEl) countEl.textContent=String(shootList.length);
  grid.innerHTML = filtered.map(p => `
    <article class="pose-card" data-id="${p.id}" role="button" tabindex="0" aria-label="Open ${p.title} in camera">
      <button class="save-pose ${favorites.has(p.id)?"saved":""}" data-fav="${p.id}" aria-label="Save ${p.title}">${favorites.has(p.id)?"♥":"♡"}</button>
      <button class="shoot-add ${shootList.includes(p.id)?"added":""}" data-shoot="${p.id}" aria-label="${shootList.includes(p.id)?"Remove":"Add"} ${p.title} ${shootList.includes(p.id)?"from":"to"} shoot list">${shootList.includes(p.id)?"✓":"＋"}</button>
      <div class="pose-image"><img src="${p.original}" alt="${p.title}" loading="lazy"></div>
      <div class="pose-card-info"><strong>${p.title}</strong><small>${categoryNames[p.category]}</small></div>${p.ready===false?'<span class="not-ready-tag">Not ready yet</span>':''}
    </article>`).join("");
}
function toast(msg){const el=$("#toast");el.textContent=msg;el.classList.add("show");setTimeout(()=>el.classList.remove("show"),2200);}

/* ---- Phase 3: shoot list ---- */

function saveShootList(){localStorage.setItem(shootKey,JSON.stringify(shootList));}

function toggleShoot(id){
  const i=shootList.indexOf(id);
  if(i>=0) shootList.splice(i,1);
  else{
    if(shootList.length>=8){toast("Up to 8 poses per shoot list.");return;}
    shootList.push(id);
  }
  saveShootList();
  const added=shootList.includes(id);
  const title=poses.find(p=>p.id===id)?.title||"pose";
  document.querySelectorAll(".shoot-add").forEach(btn=>{
    if(btn.dataset.shoot!==id) return;
    btn.classList.toggle("added",added);
    btn.textContent=added?"✓":"＋";
    btn.setAttribute("aria-label",`${added?"Remove":"Add"} ${title} ${added?"from":"to"} shoot list`);
  });
  const countEl=$("#shootCount");
  if(countEl) countEl.textContent=String(shootList.length);
  toast(added?"Added to shoot list":"Removed from shoot list");
}

function renderShootPanel(){
  const items=$("#shootItems");
  if(!items) return;
  const byId=new Map(poses.map(p=>[p.id,p]));
  items.innerHTML=shootList.map((id,index)=>{
    const p=byId.get(id);
    if(!p) return "";
    const note=p.ready===false?" (not ready yet)":"";
    return `<li><span>${index+1}. ${escapeHtml(p.title)}${note}</span><button type="button" data-remove="${id}" aria-label="Remove ${escapeHtml(p.title)}">×</button></li>`;
  }).join("");
  const queue=buildShootQueue(shootList,poses,8);
  $("#startShootBtn").disabled=queue.length===0;
  $("#shootHint").textContent=queue.length?`${queue.length} ${queue.length===1?"pose":"poses"} ready.`:"Pick poses with the ＋ button on any card.";
}

function openShootPanel(){
  renderShootPanel();
  $("#shootModal").classList.remove("hidden");
  $("#closeShoot").focus();
}

function closeShootPanel(){
  $("#shootModal").classList.add("hidden");
  $("#shootListBtn").focus();
}

function startShoot(){
  const queue=buildShootQueue(shootList,poses,8);
  if(!queue.length){toast("Add at least one ready pose first.");return;}
  shootMode=true;shootIndex=0;shootQueuePoses=queue;
  closeShootPanel();
  openCamera(queue[0],{keepShoot:true});
}

function shootStep(){
  if(!shootMode||!shootQueuePoses.length) return;
  if(shootIndex<shootQueuePoses.length-1){
    shootIndex++;
    openCamera(shootQueuePoses[shootIndex],{keepShoot:true});
    return;
  }
  shootMode=false;shootQueuePoses=[];
  closeCamera();
  toast("Shoot complete — nice work! 🎉");
}

function updateShootUi(){
  const next=$("#shootNextBtn");
  if(!next) return;
  next.classList.toggle("hidden",!shootMode);
  if(!shootMode) return;
  if(shootQueuePoses.length){
    $("#cameraPoseNumber").textContent=`POSE ${shootIndex+1} OF ${shootQueuePoses.length}`;
    next.textContent=shootIndex>=shootQueuePoses.length-1?"Finish":"Next pose →";
  }
}
async function openGuideMe(){
  const p=poses[0];
  if(!p)return;
  // Guide Me means "read the room first". Do not show a pose before the scan.
  await openCamera(p,{scanFirst:true});
  toast("Point at the room — scanning in a moment.");
  await new Promise(r=>setTimeout(r,3000));
  const cam=$("#cameraVideo");
  if(cam&&cam.videoWidth) startSceneScan();
  else{
    // Camera never produced a frame; let the user choose a pose normally.
    $("#cameraPoseTitle").textContent=p.title;
    $("#cameraPoseNumber").textContent=p.number ? `POSE ${String(p.number).padStart(2,"0")} / 30` : "POSEMUSE ORIGINAL";
    $("#poseOverlay").src=p.overlay;
    $("#poseOverlay").classList.remove("hidden");
  }
}
async function openCamera(p,{keepShoot=false,scanFirst=false}={}){
  if(p.ready===false){toast("Not ready yet — please choose another pose.");return;}
  if(!keepShoot){shootMode=false;shootQueuePoses=[];}
  selectedPose=p;
  $("#homeScreen").classList.add("hidden");$("#cameraScreen").classList.remove("hidden");
  const poseCue=$("#poseCue");
  if(scanFirst){
    $("#poseOverlay").classList.add("hidden");
    $("#poseOverlay").removeAttribute("src");
    $("#cameraPoseTitle").textContent="Scanning this room…";
    $("#cameraPoseNumber").textContent="GUIDE ME";
    poseCue.textContent="";
    $("#scanStatus").classList.add("hidden");
  }else{
    $("#poseOverlay").src=p.overlay;$("#poseOverlay").style.opacity=Number($("#opacityRange").value)/100;
    $("#poseOverlay").classList.remove("hidden");
    $("#cameraPoseTitle").textContent=p.title;
    $("#cameraPoseNumber").textContent=p.number ? `POSE ${String(p.number).padStart(2,"0")} / 30` : "POSEMUSE ORIGINAL";
    $("#scanStatus").classList.add("hidden");
    showPoseCue(coachCue(p));
  }
  updateShootUi();
  const seatBtn=$("#seatBtn");
  if(seatBtn) seatBtn.classList.toggle("hidden",p.category!=="seated");
  clearSeat();
  $("#favoriteCameraBtn").textContent=favorites.has(p.id)?"♥":"♡";
  setControlsHidden(false,{focus:false});
  setAdjustOpen(false,{focus:false});
  resetControls();
  await startCamera();
}
async function startCamera(){
  if(!navigator.mediaDevices?.getUserMedia){$("#cameraStatus").textContent="Camera access isn't supported in this browser.";return;}
  const token=++cameraStartToken;
  stopPoseLoop();
  try{
    if(stream){stream.getTracks().forEach(t=>t.stop());stream=null;}
    const nextStream=await navigator.mediaDevices.getUserMedia({
      video:{
        facingMode:{ideal:facing},
        width:{ideal:1920},
        height:{ideal:1440},
        aspectRatio:{ideal:4/3},
        frameRate:{ideal:30}
      },
      audio:false
    });
    if(token!==cameraStartToken){nextStream.getTracks().forEach(t=>t.stop());return;}
    stream=nextStream;
    const video=$("#cameraVideo");video.muted=true;video.playsInline=true;video.srcObject=stream;await video.play();
    if(!video.videoWidth){
      // Some browsers report 0 for a moment after play(). Wait briefly for the
      // first frame instead of failing straight away.
      await new Promise((resolve,reject)=>{
        let waited=0;
        const iv=setInterval(()=>{
          if(video.videoWidth){clearInterval(iv);resolve();}
          else if((waited+=50)>=2000){clearInterval(iv);reject(new Error("Camera frames not ready"));}
        },50);
      });
    }
    mirrored=facing==="user";mirrorDeliberate=false;$("#cameraVideo").classList.toggle("mirrored",mirrored);
    fitOverlayToVideo();
    const track=stream.getVideoTracks()[0];
    console.info("PoseMuse camera",`${video.videoWidth}x${video.videoHeight}`,track?.getSettings?.());
    $("#cameraStatus").textContent="";
    startPoseLoop();
    startCameraWatch();
  }catch(err){
    if(token!==cameraStartToken) return;
    const name=err?.name||"";
    let message="Couldn't open the camera. Check permission and try again.";
    if(name==="NotAllowedError"||name==="PermissionDeniedError"||name==="SecurityError") message="Camera permission denied. Allow camera access in Safari settings, then try again.";
    else if(name==="NotFoundError"||name==="DevicesNotFoundError") message="No camera found on this device.";
    else if(name==="NotReadableError"||name==="TrackStartError") message="Camera is busy. Close other apps using it, then try again.";
    else if(name==="OverconstrainedError") message="Camera settings aren't supported. Try flipping the camera.";
    $("#cameraStatus").textContent=message;
  }
}

/* ---- Camera revive: iOS can hand back a black preview after a download ---- */

function stopCameraWatch(){
  if(cameraWatch){clearInterval(cameraWatch);cameraWatch=null;}
}

function startCameraWatch(){
  stopCameraWatch();
  cameraWatch=setInterval(()=>{ensureCameraAlive();},2000);
}

function restartCamera(){
  if(cameraRestartPromise) return cameraRestartPromise;
  cameraRevives++;
  cameraRestartPromise=startCamera().finally(()=>{cameraRestartPromise=null;});
  return cameraRestartPromise;
}

/* Re-attach or restart the camera only when it is genuinely dead or blank. */
function frameBrightness(video){
  try{
    const sample=document.createElement("canvas");
    sample.width=32;sample.height=32;
    const ctx=sample.getContext("2d",{willReadFrequently:true});
    ctx.drawImage(video,0,0,32,32);
    const data=ctx.getImageData(0,0,32,32).data;
    let sum=0;
    for(let i=0;i<data.length;i+=4){sum+=(data[i]+data[i+1]+data[i+2])/3;}
    return sum/(32*32*255);
  }catch(err){return -1;}
}

async function ensureCameraAlive(){
  if($("#cameraScreen").classList.contains("hidden")) return;
  if(!stream) return;
  const video=$("#cameraVideo");
  if(!video) return;
  const track=stream.getVideoTracks()[0];
  const dead=!track||track.readyState==="ended";
  const blank=video.videoWidth===0;
  if(!dead&&!blank){
    if(video.paused){try{await video.play();}catch(err){}}
    // Only look for a black frame for a short time after a save, which is when
    // iOS Safari is known to hand back a black preview. Two black samples in a
    // row trigger one clean restart.
    if(performance.now()<savedRecentlyUntil){
      const brightness=frameBrightness(video);
      lastBrightness=brightness;
      if(brightness>=0&&brightness<0.01){
        blackStrikes++;
        if(blackStrikes<2) return;
      }else{
        blackStrikes=0;
        return;
      }
    }else{
      blackStrikes=0;
      return;
    }
  }
  blackStrikes=0;
  if(performance.now()<cameraRestartAt) return;
  cameraRestartAt=performance.now()+4000;
  await restartCamera();
}

/* After saving a photo on iOS the page can be hidden. When it comes back we
   make sure the preview is live again instead of leaving a black frame. */
function reviveAfterSave(){
  if($("#cameraScreen").classList.contains("hidden")) return;
  if(!stream) return;
  ensureCameraAlive().then(()=>{
    const video=$("#cameraVideo");
    if(video&&video.paused){video.play().catch(()=>{});}
  });
}

async function reviveAfterSaveHard(){
  if($("#cameraScreen").classList.contains("hidden")) return;
  if(!stream) return;
  savedRecentlyUntil=0;
  await restartCamera();
}
function fitOverlayToVideo(){
  const stage=$("#cameraStage"), video=$("#cameraVideo");
  if(!stage||!video||!video.videoWidth||!video.videoHeight) return;
  const stageWidth=stage.clientWidth, stageHeight=stage.clientHeight;
  if(!stageWidth||!stageHeight) return;
  // The camera picture is displayed with object-fit: cover, so it always fills
  // the whole stage. The mannequin is sized against that visible area.
  stage.style.setProperty("--video-content-width",`${stageWidth}px`);
  stage.style.setProperty("--video-content-height",`${stageHeight}px`);
}

/* ---- Phase 2: on-device body guide ---- */

function poseCanvasSize(){
  const canvas=$("#poseCanvas"), stage=$("#cameraStage");
  if(!canvas||!stage) return null;
  const width=stage.clientWidth, height=stage.clientHeight;
  if(!width||!height) return null;
  const dpr=Math.min(window.devicePixelRatio||1,2);
  const pixelWidth=Math.round(width*dpr), pixelHeight=Math.round(height*dpr);
  if(canvas.width!==pixelWidth||canvas.height!==pixelHeight){
    canvas.width=pixelWidth;canvas.height=pixelHeight;
  }
  const ctx=canvas.getContext("2d");
  ctx.setTransform(dpr,0,0,dpr,0,0);
  return {ctx,width,height};
}

function clearPoseCanvas(){
  const size=poseCanvasSize();
  if(size) size.ctx.clearRect(0,0,size.width,size.height);
}

function drawPose(landmarks){
  const size=poseCanvasSize();
  if(!size) return;
  const {ctx,width,height}=size;
  ctx.clearRect(0,0,width,height);
  if(!guideOn||!landmarks) return;
  const video=$("#cameraVideo");
  if(!video.videoWidth) return;
  const rect=videoCropRect(video.videoWidth,video.videoHeight,width,height);
  const points=landmarks.map(p=>mapToStage(p,rect,mirrored));
  ctx.lineWidth=2;
  ctx.strokeStyle="rgba(126,240,176,.38)";
  ctx.fillStyle="rgba(126,240,176,.55)";
  for(const [a,b] of POSE_CONNECTIONS){
    if(!visible(landmarks[a])||!visible(landmarks[b])) continue;
    ctx.beginPath();ctx.moveTo(points[a].x,points[a].y);ctx.lineTo(points[b].x,points[b].y);ctx.stroke();
  }
  for(let i=11;i<=28;i++){
    if(!visible(landmarks[i])) continue;
    ctx.beginPath();ctx.arc(points[i].x,points[i].y,2.6,0,Math.PI*2);ctx.fill();
  }
}

function showSmartHint(text){
  const el=$("#smartHint");
  if(el.textContent!==text) el.textContent=text;
  el.classList.add("show");
}

function hideSmartHint(){
  $("#smartHint").classList.remove("show");
}

function updateFramingHint(landmarks,now){
  if(!hintsOn){hideSmartHint();return;}
  const hint=landmarks?framingHint(landmarks):null;
  if(hint){
    hintClearSince=0;
    if(hintShown!==hint){hintShown=hint;hintSince=now;}
    if(now-hintSince>=700) showSmartHint(hint);
  }else{
    if(hintShown&&!hintClearSince) hintClearSince=now;
    if(hintClearSince&&now-hintClearSince>=500){hintShown=null;hintClearSince=0;hideSmartHint();}
  }
}

/* Optional hands-free shot. Advisory only — the manual shutter always works. */
function maybeSteadyCapture(landmarks,now){
  if(!steadyShutter||!landmarks) return;
  if(!$("#overlayPanel").classList.contains("hidden")) return;
  if($("#cameraScreen").classList.contains("hidden")) return;
  if(steadyNeedsMove){
    if(!hipsMoved(steadyLastHip,landmarks)) return;
    steadyNeedsMove=false;steadyLastHip=null;
    steadyCheck=makeSteadyTracker(1300,0.008);
    steadyPauseUntil=now+600;
    return;
  }
  if(!steadyCheck(landmarks,now)) return;
  const snap=computeSnap(landmarks);
  if(!autoCaptureReady({enabled:steadyShutter,now,pauseUntil:steadyPauseUntil,snap})) return;
  steadyNeedsMove=true;
  steadyLastHip={x:(landmarks[23].x+landmarks[24].x)/2,y:(landmarks[23].y+landmarks[24].y)/2};
  steadyCheck=makeSteadyTracker(1300,0.008);
  steadyPauseUntil=now+1200;
  toast("Steady — photo taken automatically.");
  capturePhoto();
}

function stopPoseLoop(){
  poseLoopToken++;
  poseLandmarks=null;poseSmooth=null;
  clearPoseCanvas();
  hideSmartHint();
}

async function startPoseLoop(){
  const token=++poseLoopToken;
  poseLandmarks=null;poseSmooth=null;hintShown=null;hintSince=0;hintClearSince=0;
  steadyCheck=makeSteadyTracker(1300,0.008);
  steadyPauseUntil=performance.now()+2500;
  steadyNeedsMove=false;steadyLastHip=null;
  hideSmartHint();
  clearPoseCanvas();
  if(!poseDetector){
    $("#cameraStatus").textContent="Getting body guide ready…";
    try{
      poseDetector=await loadPoseDetector();
      poseLoadFailed=false;
    }catch(err){
      poseDetector=null;
      poseLoadFailed=true;
      if(token===poseLoopToken) $("#cameraStatus").textContent="";
      toast("Body guide unavailable. Camera still works.");
      return;
    }
    if(token!==poseLoopToken) return;
    $("#cameraStatus").textContent="";
  }
  runPoseLoop(token);
}

function runPoseLoop(token){
  const video=$("#cameraVideo");
  if(!video||!poseDetector) return;
  const input=document.createElement("canvas");
  const inputWidth=256;
  input.width=inputWidth;
  input.height=Math.max(1,Math.round(inputWidth*(video.videoHeight||3)/(video.videoWidth||4)));
  const inputCtx=input.getContext("2d",{willReadFrequently:true});
  let last=0;
  let everyMs=liteMode?160:100;
  const schedule=(cb)=>setTimeout(()=>cb(performance.now()),30);
  const tick=()=>{
    if(token!==poseLoopToken) return;
    schedule((now)=>{
      if(token!==poseLoopToken) return;
      const minEvery=liteMode?160:100;
      if(everyMs<minEvery) everyMs=minEvery;
      if(video.videoWidth&&now-last>=everyMs){
        last=now;
        try{
          inputCtx.drawImage(video,0,0,input.width,input.height);
          const t0=performance.now();
          const result=poseDetector.detectForVideo(input,t0);
          const ms=performance.now()-t0;
          poseStats.avgMs=poseStats.avgMs*0.75+ms*0.25;
          if(poseStats.avgMs>60) everyMs=Math.min(220,everyMs+10);
          else if(poseStats.avgMs<35) everyMs=Math.max(liteMode?160:100,everyMs-5);
          const raw=result?.landmarks?.[0]||null;
          poseSmooth=raw?smoothLandmarks(raw,poseSmooth,{alpha:0.45}):null;
          poseLandmarks=poseSmooth;
          drawPose(poseLandmarks);
          updateFramingHint(poseLandmarks,now);
          maybeSteadyCapture(poseLandmarks,now);
        }catch(err){
          // A single bad frame must never stop the camera.
        }
      }
      tick();
    });
  };
  tick();
}

async function overlayBodyBounds(){
  const img=$("#poseOverlay");
  if(!img||!img.naturalWidth||!img.naturalHeight) return null;
  const key=img.src;
  if(overlayBoundsCache.has(key)) return overlayBoundsCache.get(key);
  const width=96, height=Math.max(1,Math.round(width*img.naturalHeight/img.naturalWidth));
  const canvas=document.createElement("canvas");
  canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext("2d",{willReadFrequently:true});
  ctx.drawImage(img,0,0,width,height);
  let data;
  try{data=ctx.getImageData(0,0,width,height).data;}catch(err){return null;}
  let minX=width,minY=height,maxX=0,maxY=0;
  for(let y=0;y<height;y++){
    for(let x=0;x<width;x++){
      if(data[(y*width+x)*4+3]>16){
        if(x<minX)minX=x;
        if(x>maxX)maxX=x;
        if(y<minY)minY=y;
        if(y>maxY)maxY=y;
      }
    }
  }
  if(maxX<minX||maxY<minY) return null;
  const bounds={top:minY/height,bottom:maxY/height,left:minX/width,right:maxX/width};
  overlayBoundsCache.set(key,bounds);
  return bounds;
}

async function fitMannequinToBody(){
  if(poseLoadFailed){toast("Body guide isn't available in this browser. Camera still works.");return;}
  if(!poseLandmarks){toast("Stand in view so I can see your head and feet.");return;}
  const snap=computeSnap(poseLandmarks);
  if(!snap){toast("Stand back so I can see your head and feet.");return;}
  const stage=$("#cameraStage"), video=$("#cameraVideo");
  const stageWidth=stage.clientWidth, stageHeight=stage.clientHeight;
  if(!stageWidth||!stageHeight||!video.videoWidth){toast("Camera isn't ready yet.");return;}
  const rect=videoCropRect(video.videoWidth,video.videoHeight,stageWidth,stageHeight);
  const top=mapToStage({x:snap.cx,y:snap.top},rect,mirrored);
  const bottom=mapToStage({x:snap.cx,y:snap.bottom},rect,mirrored);
  const personHeight=bottom.y-top.y;
  if(personHeight<40){toast("Step closer so I can fit the pose.");return;}
  const bounds=await overlayBodyBounds();
  const bodyFraction=bounds?Math.max(0.2,bounds.bottom-bounds.top):1;
  const baseHeight=stageHeight*0.78;
  const scale=Math.max(65,Math.min(140,Math.round((personHeight/(baseHeight*bodyFraction))*100)));
  $("#scaleRange").value=scale;
  const overlayHeight=baseHeight*scale/100;
  const img=$("#poseOverlay");
  const overlayWidth=overlayHeight*(img.naturalWidth/img.naturalHeight);
  const bodyCenterX=bounds?(bounds.left+bounds.right)/2:0.5;
  const bodyBottom=bounds?bounds.bottom:1;
  overlayOffsetX=Math.round(bottom.x-stageWidth/2-overlayWidth*(bodyCenterX-0.5));
  overlayOffsetY=Math.round(bottom.y-stageHeight/2-overlayHeight*(bodyBottom-0.5));
  updateOverlay();
  toast("Mannequin fitted to you.");
  mannequinMode="snap";
}

/* ---- Scene scan + Placed mode (Phase 5) ---- */

async function startSceneScan(){
  const video=$("#cameraVideo");
  if(!video||!video.videoWidth){toast("Camera isn't ready yet.");return;}
  const glow=$("#scanGlow"), text=$("#scanText");
  if(glow){glow.classList.remove("hidden");glow.classList.add("on");}
  if(text){text.textContent="scanning...";text.classList.remove("hidden");text.classList.add("on");}
  try{
    const scene=await scanScene(video,{frames:4,width:120});
    const cycler=createCycler(scene,poses,3);
    scanCycler=cycler;
    const plan=cycler.current();
    if(!plan){restorePoseAfterFailedScan();return;}
    await applyScanPlan(plan);
    if(text) text.textContent=`Pose ${cycler.label()}`;
    const status=$("#scanStatus");
    if(status){status.textContent=`${plan.pose?.title || "Pose"} — ${plan.reason || ""}`;status.classList.remove("hidden");}
  }catch(err){
    restorePoseAfterFailedScan();
  }finally{
    if(glow){glow.classList.remove("on");glow.classList.add("hidden");}
    if(text){text.classList.remove("on");text.classList.add("hidden");}
  }
}

function restorePoseAfterFailedScan(){
  const img=$("#poseOverlay");
  if(!img.classList.contains("hidden")) return;
  const p=(selectedPose&&poses.find(x=>x.id===selectedPose.id))||poses[0];
  if(!p) return;
  img.src=p.overlay;
  img.classList.remove("hidden");
  $("#cameraPoseTitle").textContent=p.title;
  $("#cameraPoseNumber").textContent=p.number ? `POSE ${String(p.number).padStart(2,"0")} / 30` : "POSEMUSE ORIGINAL";
  showPoseCue(coachCue(p));
}

async function setOverlayPose(pose){
  const img=$("#poseOverlay");
  const src=pose&&pose.overlay;
  if(src&&img.getAttribute("src")!==src){
    img.src=src;
    try{await img.decode();}catch(err){}
  }
  img.classList.remove("hidden");
}

/* The real floor the person is standing on, measured from their ankles. */
function groundYFromBody(stageWidth,stageHeight,fallback){
  const video=$("#cameraVideo");
  if(!video||!video.videoWidth||!poseLandmarks||poseLandmarks.length<29) return fallback;
  if(!visible(poseLandmarks[27])||!visible(poseLandmarks[28])) return fallback;
  const rect=videoCropRect(video.videoWidth,video.videoHeight,stageWidth,stageHeight);
  const left=mapToStage(poseLandmarks[27],rect,mirrored);
  const right=mapToStage(poseLandmarks[28],rect,mirrored);
  const y=(left.y+right.y)/2;
  return (y>stageHeight*0.2&&y<stageHeight*1.05)?y:fallback;
}

async function applyScanPlan(plan){
  if(!plan) return;
  const stage=$("#cameraStage");
  const stageWidth=stage.clientWidth, stageHeight=stage.clientHeight;
  if(!stageWidth||!stageHeight) return;
  const pose=plan.pose||selectedPose;
  await setOverlayPose(pose);
  if(pose&&pose.id){
    selectedPose=poses.find(x=>x.id===pose.id)||pose;
    $("#favoriteCameraBtn").textContent=favorites.has(selectedPose.id)?"♥":"♡";
  }
  const bounds=await overlayBodyBounds();
  const img=$("#poseOverlay");
  const aspect=(img.naturalWidth&&img.naturalHeight)?img.naturalWidth/img.naturalHeight:0.75;
  const bodyTop=bounds?bounds.top:0;
  const bodyBottom=bounds?bounds.bottom:1;
  const bodyCenterX=bounds?(bounds.left+bounds.right)/2:0.5;
  const bodyFraction=Math.max(0.2,bodyBottom-bodyTop);
  // Size the mannequin so its real body (not the transparent canvas) is the
  // height the scan asked for.
  const scalePct=Math.max(65,Math.min(140,Math.round(((plan.h??0.6)/bodyFraction)*100)));
  $("#scaleRange").value=scalePct;
  const overlayHeight=stageHeight*0.78*(scalePct/100);
  const overlayWidth=overlayHeight*aspect;
  const floorY=stageHeight*Math.max(0.3,Math.min(0.99,plan.bottom??0.85));
  const feetY=groundYFromBody(stageWidth,stageHeight,floorY);
  // Line the mannequin's real feet up with the floor, and its body centre up
  // with the suggested column.
  const centerX=plan.cx*stageWidth+(0.5-bodyCenterX)*overlayWidth;
  const centerY=feetY-(bodyBottom-0.5)*overlayHeight;
  overlayOffsetX=Math.round(centerX-stageWidth/2);
  overlayOffsetY=Math.round(centerY-stageHeight/2);
  updateOverlay();
  mannequinMode="placed";
  scanPlan=plan;
  const poseEl=$("#cameraPoseTitle");
  if(pose&&pose.title) poseEl.textContent=pose.title;
  const numEl=$("#cameraPoseNumber");
  if(pose&&pose.number) numEl.textContent=`POSE ${String(pose.number).padStart(2,"0")} / 30`;
  if(pose) showPoseCue(coachCue(pose));
  return plan;
}

/* Cycle to the next suggestion, or ask for more. */
async function cycleScan(){
  if(!scanCycler) return;
  const plan=scanCycler.cycle();
  await applyScanPlan(plan);
  const status=$("#scanStatus");
  if(status&&plan) status.textContent=`${plan.pose?.title || "Pose"} — ${plan.reason || ""}`;
}
async function moreScan(){
  if(!scanCycler) return;
  const plan=scanCycler.more();
  if(!plan) return;
  await applyScanPlan(plan);
  const status=$("#scanStatus");
  if(status) status.textContent=`${plan.pose?.title || "Pose"} — ${plan.reason || ""}`;
}

/* ---- Optional Seat helper (seated poses only) ---- */

async function overlaySeatHipFraction(p){
  if(!p) return 0.58;
  if(seatHipCache.has(p.id)) return seatHipCache.get(p.id);
  let frac=0.58;
  try{
    if(poseDetector){
      const img=new Image();
      img.src=p.original;
      await img.decode();
      const width=256, height=Math.max(1,Math.round(width*img.naturalHeight/img.naturalWidth));
      const canvas=document.createElement("canvas");
      canvas.width=width;canvas.height=height;
      canvas.getContext("2d").drawImage(img,0,0,width,height);
      const result=poseDetector.detectForVideo(canvas,performance.now());
      const f=hipFraction(result?.landmarks?.[0]);
      if(f!=null&&f>0.1&&f<0.95) frac=f;
    }
  }catch(err){}
  seatHipCache.set(p.id,frac);
  return frac;
}

function clearSeat(){
  seatMode=false;seatPlacedY=null;
  const guide=$("#seatGuide"), placer=$("#seatPlacer"), btn=$("#seatBtn");
  if(guide) guide.classList.add("hidden");
  if(placer) placer.classList.add("hidden");
  if(btn) btn.setAttribute("aria-pressed","false");
}

function startSeatPlacing(){
  if(!selectedPose) return;
  seatMode=true;seatPlacedY=null;
  $("#seatGuide").classList.add("hidden");
  $("#seatPlacer").classList.remove("hidden");
  $("#seatBtn").setAttribute("aria-pressed","true");
  showSmartHint("Tap the chair seat in the picture.");
}

async function placeSeat(event){
  if(!seatMode) return;
  const stage=$("#cameraStage");
  const rect=stage.getBoundingClientRect();
  if(!rect.width||!rect.height) return;
  const tapX=Math.max(0,Math.min(rect.width,event.clientX-rect.left));
  const tapY=Math.max(0,Math.min(rect.height,event.clientY-rect.top));
  const hipF=await overlaySeatHipFraction(selectedPose);
  const { offsetX, offsetY }=seatOffset({
    tapX,tapY,
    stageWidth:rect.width,stageHeight:rect.height,
    scalePct:Number($("#scaleRange").value),
    hipFraction:hipF,
  });
  overlayOffsetX=offsetX;overlayOffsetY=offsetY;
  updateOverlay();
  const guide=$("#seatGuide");
  guide.style.top=`${Math.round(tapY)}px`;
  guide.classList.remove("hidden");
  seatMode=false;seatPlacedY=tapY;
  $("#seatPlacer").classList.add("hidden");
  $("#seatBtn").setAttribute("aria-pressed","false");
  hideSmartHint();
  toast("Seat set. Drag the mannequin to fine-tune.");
}

function toggleSeat(){
  if(seatMode||seatPlacedY!=null){clearSeat();toast(seatMode?"Seat helper closed":"Seat line cleared");return;}
  startSeatPlacing();
}

function coachCue(p){
  const c=coaching[p.id]||{};
  return (c.cues||[])[0]||"";
}
function showPoseCue(text){
  const cue=$("#poseCue");
  cue.textContent=text;
  cue.classList.remove("fade-out");
  if(cueFadeTimer)clearTimeout(cueFadeTimer);
  if(text) cueFadeTimer=setTimeout(()=>cue.classList.add("fade-out"),4000);
}
function escapeHtml(value){
  return String(value).replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
}
function coachHtml(p){
  const c=coaching[p.id]||{};
  const cues=(c.cues||[]).filter(Boolean);
  const photographer=(c.photographer||[]).filter(Boolean);
  let html="";
  if(cues.length) html+=`<strong>How to pose</strong><ul>${cues.map(x=>`<li>${escapeHtml(x)}</li>`).join("")}</ul>`;
  if(photographer.length) html+=`<strong>For the photographer</strong><ul>${photographer.map(x=>`<li>${escapeHtml(x)}</li>`).join("")}</ul>`;
  return html||"Use the mannequin as a visual reference. Adjust its size and position to suit your framing.";
}
function setControlsHidden(hidden,{focus=true}={}){
  $("#cameraScreen").classList.toggle("controls-hidden",hidden);
  $("#hideControlsBtn").setAttribute("aria-expanded",String(!hidden));
  if(!focus) return;
  if(hidden) $("#showControlsBtn").focus(); else $("#hideControlsBtn").focus();
}
function setAdjustOpen(open,{focus=true}={}){
  $("#overlayPanel").classList.toggle("hidden",!open);
  $("#adjustBtn").setAttribute("aria-expanded",String(open));
  if(!focus) return;
  if(open) $("#opacityRange").focus(); else $("#adjustBtn").focus();
}
function closeCamera(){
  shootMode=false;shootQueuePoses=[];shootIndex=0;
  clearSeat();
  cameraStartToken++;
  stopCameraWatch();
  if(stream){stream.getTracks().forEach(t=>t.stop());stream=null;}
  const v=$("#cameraVideo");
  if(v){try{v.pause();}catch(err){}try{v.srcObject=null;}catch(err){}}
  if(timerInterval)clearInterval(timerInterval);
  if(cueFadeTimer)clearTimeout(cueFadeTimer);
  $("#poseCue").classList.remove("fade-out");
  stopPoseLoop();
  setControlsHidden(false,{focus:false});
  setAdjustOpen(false,{focus:false});
  closeDebugPanel();
  $("#cameraScreen").classList.add("hidden");$("#homeScreen").classList.remove("hidden");
}
function resetControls(){
  $("#opacityRange").value=45;$("#scaleRange").value=100;$("#rotationRange").value=0;
  $("#opacityValue").textContent="45%";$("#scaleValue").textContent="100%";$("#rotationValue").textContent="0°";
  overlayOffsetX=0;overlayOffsetY=0;activePointers.clear();
  $("#poseOverlay").style.height="";$("#poseOverlay").style.width="";$("#poseOverlay").style.clipPath="none";
  $("#poseOverlay").style.transform="translate(calc(-50% + 0px),calc(-50% + 0px)) scale(1) rotate(0deg)";
  mirrored=false;mirrorDeliberate=false;$("#cameraVideo").classList.remove("mirrored");$("#mirrorBtn").setAttribute("aria-pressed","false");
  clearSeat();
}
function updateOverlay(){
  const clamped=clampOverlay({ opacity:Number($("#opacityRange").value), scale:Number($("#scaleRange").value), rotation:Number($("#rotationRange").value) });
  $("#poseOverlay").style.opacity=clamped.opacity/100;
  $("#poseOverlay").style.transform=`translate(calc(-50% + ${overlayOffsetX}px),calc(-50% + ${overlayOffsetY}px)) scale(${clamped.scale/100}) rotate(${clamped.rotation}deg)`;
  $("#opacityValue").textContent=`${Math.round(clamped.opacity)}%`;
  $("#scaleValue").textContent=`${Math.round(clamped.scale)}%`;
  $("#rotationValue").textContent=`${clamped.rotation}°`;
  $("#poseOverlay").style.clipPath="none";
}
function capturePhoto(){
  const video=$("#cameraVideo");
  if(!video.videoWidth){toast("Camera isn't ready yet.");return;}
  // Save exactly what the preview shows: crop the camera frame to the same
  // tall shape as the on-screen preview, the way the native Camera app does.
  const vw=video.videoWidth, vh=video.videoHeight;
  const stage=$("#cameraStage");
  const displayAspect=(stage&&stage.clientWidth&&stage.clientHeight)?stage.clientWidth/stage.clientHeight:3/4;
  let sw=vw, sh=vh, sx=0, sy=0;
  if(vw/vh>displayAspect){sw=Math.round(vh*displayAspect);sx=Math.round((vw-sw)/2);}
  else{sh=Math.round(vw/displayAspect);sy=Math.round((vh-sh)/2);}
  const canvas=document.createElement("canvas");
  canvas.width=sw;canvas.height=sh;
  const ctx=canvas.getContext("2d");
  const doMirror=resolveSavedMirror({ mirrored, mirrorDeliberate });
  if(doMirror){ctx.translate(canvas.width,0);ctx.scale(-1,1);}
  ctx.drawImage(video,sx,sy,sw,sh,0,0,sw,sh);
  canvas.toBlob(blob=>{
    if(!blob){toast("Couldn't prepare the photo.");return;}
    const url=URL.createObjectURL(blob),a=document.createElement("a");
    a.href=url;a.download=`PoseMuse-${selectedPose.id}.jpg`;a.click();
    setTimeout(()=>URL.revokeObjectURL(url),3000);
    savedRecentlyUntil=performance.now()+15000;
    setTimeout(()=>reviveAfterSave(),1200);
    toast("Photo saved to your downloads.");
  },"image/jpeg",.94);
}
function startTimer(){
  timerSeconds=timerSeconds===0?3:timerSeconds===3?5:timerSeconds===5?10:0;
  $("#timerLabel").textContent=timerSeconds?`${timerSeconds}s`:"Timer";
  if(timerSeconds===0)toast("Timer off");else toast(`${timerSeconds}-second timer selected`);
}
function runCapture(){
  const delay=timerSeconds;
  if(!delay){capturePhoto();return;}
  let remaining=delay;$("#cameraStatus").textContent=`Photo in ${remaining}…`;
  if(timerInterval)clearInterval(timerInterval);
  timerInterval=setInterval(()=>{remaining--;if(remaining<=0){clearInterval(timerInterval);$("#cameraStatus").textContent="";capturePhoto();}else $("#cameraStatus").textContent=`Photo in ${remaining}…`;},1000);
}

// Hidden diagnostics. Triple-tap the pose name on the camera screen.
let debugTaps=0, debugTapTimer=null;
function describeTrack(){
  if(!stream) return {label:"no stream",settings:{},capabilities:{}};
  const track=stream.getVideoTracks()[0];
  if(!track) return {label:"no video track",settings:{},capabilities:{}};
  let settings={},capabilities={};
  try{settings=track.getSettings?.()||{};}catch(err){settings={error:String(err)};}
  try{capabilities=track.getCapabilities?.()||{};}catch(err){capabilities={};}
  return {label:track.label||"",settings,capabilities};
}
function buildDebugInfo(){
  const video=$("#cameraVideo"),stage=$("#cameraStage"),overlay=$("#poseOverlay");
  const vr=video.getBoundingClientRect(),sr=stage.getBoundingClientRect(),or=overlay.getBoundingClientRect();
  const track=describeTrack();
  const lines=[
    `URL: ${location.href}`,
    `Viewport: ${innerWidth} x ${innerHeight} @${devicePixelRatio}x`,
    `Screen: ${screen.width} x ${screen.height} · orientation=${screen.orientation?.type||"?"}`,
    ``,
    `VIDEO pixels: ${video.videoWidth} x ${video.videoHeight}`,
    `VIDEO box: ${Math.round(vr.width)} x ${Math.round(vr.height)}`,
    `VIDEO object-fit: ${getComputedStyle(video).objectFit}`,
    `VIDEO readyState: ${video.readyState}`,
    `VIDEO currentTime: ${video.currentTime.toFixed(2)}`,
    `VIDEO brightness: ${lastBrightness < 0 ? "n/a" : lastBrightness.toFixed(3)}`,
    `CAMERA revives: ${cameraRevives}`,
    ``,
    `STAGE box: ${Math.round(sr.width)} x ${Math.round(sr.height)} (ratio ${(sr.width/sr.height).toFixed(3)})`,
    `STAGE aspect-ratio: ${getComputedStyle(stage).aspectRatio}`,
    `OVERLAY box: ${Math.round(or.width)} x ${Math.round(or.height)}`,
    `BODY detected: ${poseLandmarks ? "yes" : "no"}`,
    `BODY inference avg: ${poseStats.avgMs.toFixed(1)} ms`,
    `BODY guide/hints/lite/steady: ${guideOn}/${hintsOn}/${liteMode}/${steadyShutter}`,
    ``,
    `TRACK label: ${track.label||"?"}`,
    `TRACK settings: ${JSON.stringify(track.settings)}`,
    `TRACK capabilities: ${JSON.stringify(track.capabilities)}`,
    ``,
    `UA: ${navigator.userAgent}`
  ];
  return lines.join("\n");
}
function openDebugPanel(){
  $("#debugText").textContent=buildDebugInfo();
  $("#debugPanel").classList.remove("hidden");
}
function closeDebugPanel(){
  $("#debugPanel").classList.add("hidden");
  $("#cameraPoseTitle").focus?.();
}
function registerDebugTap(){
  debugTaps++;
  clearTimeout(debugTapTimer);
  debugTapTimer=setTimeout(()=>{debugTaps=0;},800);
  if(debugTaps>=3){debugTaps=0;clearTimeout(debugTapTimer);openDebugPanel();}
}
async function copyDebugInfo(){
  const text=$("#debugText").textContent;
  try{
    await navigator.clipboard.writeText(text);
    toast("Debug info copied. Paste it in chat.");
  }catch(err){
    const area=document.createElement("textarea");
    area.value=text;area.style.position="fixed";area.style.opacity="0";
    document.body.appendChild(area);area.select();
    try{document.execCommand("copy");toast("Debug info copied. Paste it in chat.");}
    catch(_){toast("Couldn't copy automatically. Select the text and copy it.");}
    area.remove();
  }
}

// Drag with one finger/mouse; pinch with two fingers to resize the mannequin.
const overlayEl = $("#poseOverlay");
function pointerDistance(a,b){return Math.hypot(a.x-b.x,a.y-b.y);}
overlayEl.addEventListener("pointerdown", e=>{
  e.preventDefault(); overlayEl.setPointerCapture(e.pointerId);
  activePointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
  if(activePointers.size===1) dragStart={x:e.clientX,y:e.clientY,ox:overlayOffsetX,oy:overlayOffsetY};
  if(activePointers.size===2){const pts=[...activePointers.values()];pinchStartDistance=pointerDistance(pts[0],pts[1]);pinchStartScale=Number($("#scaleRange").value);}
});
overlayEl.addEventListener("pointermove", e=>{
  if(!activePointers.has(e.pointerId)) return;
  activePointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
  if(activePointers.size===1 && dragStart){overlayOffsetX=dragStart.ox+(e.clientX-dragStart.x);overlayOffsetY=dragStart.oy+(e.clientY-dragStart.y);updateOverlay();}
  else if(activePointers.size===2 && pinchStartDistance>0){const pts=[...activePointers.values()];const factor=pointerDistance(pts[0],pts[1])/pinchStartDistance;const next=Math.max(65,Math.min(140,Math.round(pinchStartScale*factor)));$("#scaleRange").value=next;updateOverlay();}
});
function finishPointer(e){activePointers.delete(e.pointerId);if(activePointers.size===0){dragStart=null;pinchStartDistance=0;}else if(activePointers.size===1){const p=[...activePointers.values()][0];dragStart={x:p.x,y:p.y,ox:overlayOffsetX,oy:overlayOffsetY};pinchStartDistance=0;}}
overlayEl.addEventListener("pointerup",finishPointer);overlayEl.addEventListener("pointercancel",finishPointer);overlayEl.addEventListener("lostpointercapture",finishPointer);

grid.addEventListener("click",e=>{
  const shoot=e.target.closest("[data-shoot]");
  if(shoot){toggleShoot(shoot.dataset.shoot);return;}
  const fav=e.target.closest("[data-fav]");
  if(fav){const id=fav.dataset.fav;favorites.has(id)?favorites.delete(id):favorites.add(id);saveFavorites();render();return;}
  const card=e.target.closest("[data-id]");if(card){const p=poses.find(x=>x.id===card.dataset.id);if(p)openCamera(p);}
});
grid.addEventListener("keydown",e=>{
  if(e.key!=="Enter"&&e.key!==" ")return;
  const card=e.target.closest(".pose-card");
  if(!card||e.target.closest("button"))return;
  e.preventDefault();
  const p=poses.find(x=>x.id===card.dataset.id);
  if(p)openCamera(p);
});
$("#categoryFilters").addEventListener("click",e=>{const b=e.target.closest("[data-category]");if(!b)return;activeCategory=b.dataset.category;document.querySelectorAll(".filter").forEach(x=>{x.classList.toggle("active",x===b);x.setAttribute("aria-pressed",String(x===b));});render();});
$("#locationFilter").addEventListener("change",e=>{activeLocation=e.target.value;render();});
$("#backBtn").addEventListener("click",closeCamera);
$("#shootListBtn").addEventListener("click",openShootPanel);
$("#guideMeBtn").addEventListener("click",openGuideMe);
$("#closeShoot").addEventListener("click",closeShootPanel);
$("#startShootBtn").addEventListener("click",startShoot);
$("#shootNextBtn").addEventListener("click",shootStep);
$("#shootItems").addEventListener("click",e=>{const rm=e.target.closest("[data-remove]");if(rm){toggleShoot(rm.dataset.remove);renderShootPanel();}});
$("#opacityRange").addEventListener("input",updateOverlay);$("#scaleRange").addEventListener("input",updateOverlay);$("#rotationRange").addEventListener("input",updateOverlay);
$("#switchCameraBtn").addEventListener("click",async()=>{facing=facing==="environment"?"user":"environment";await startCamera();});
$("#mirrorBtn").addEventListener("click",e=>{mirrored=!mirrored;mirrorDeliberate=true;$("#cameraVideo").classList.toggle("mirrored",mirrored);e.currentTarget.setAttribute("aria-pressed",String(mirrored));toast(mirrored?"View flipped (mirror)":"View normal");});
$("#resetBtn").addEventListener("click",()=>{resetControls();toast("Overlay adjustments reset");});
$("#fitBtn").addEventListener("click",fitMannequinToBody);
$("#scanSceneBtn").classList.add("hidden");
$("#scanSceneBtn").addEventListener("click",startSceneScan);
$("#scanInCoachBtn").addEventListener("click",async()=>{ await startSceneScan(); $("#infoModal").classList.add("hidden"); });
$("#scanCycleBtn").addEventListener("click",cycleScan);
$("#scanMoreBtn").addEventListener("click",moreScan);
$("#scanFollowBtn").addEventListener("click",()=>{mannequinMode="snap";const status=$("#scanStatus");if(status)status.textContent="";toast("Follow me — the mannequin follows you again.");});
$("#seatBtn").addEventListener("click",toggleSeat);
$("#seatPlacer").addEventListener("click",placeSeat);
$("#guideToggle").addEventListener("change",e=>{guideOn=e.target.checked;if(!guideOn)clearPoseCanvas();else drawPose(poseLandmarks);});
$("#hintsToggle").addEventListener("change",e=>{hintsOn=e.target.checked;if(!hintsOn)hideSmartHint();});
$("#liteToggle").addEventListener("change",e=>{liteMode=e.target.checked;});
$("#steadyToggle").addEventListener("change",e=>{steadyShutter=e.target.checked;steadyCheck=makeSteadyTracker(1300,0.008);steadyNeedsMove=false;steadyLastHip=null;steadyPauseUntil=performance.now()+(e.target.checked?2500:0);toast(e.target.checked?"Steady shutter on — photo fires when you hold still":"Steady shutter off");});
$("#adjustBtn").addEventListener("click",()=>setAdjustOpen($("#overlayPanel").classList.contains("hidden")));
$("#closeAdjustBtn").addEventListener("click",()=>setAdjustOpen(false));
$("#hideControlsBtn").addEventListener("click",()=>{setControlsHidden(true);toast("Controls hidden. Tap Show controls to bring them back.");});
$("#showControlsBtn").addEventListener("click",()=>{setControlsHidden(false);toast("Controls shown");});
$("#timerBtn").addEventListener("click",startTimer);
$("#captureBtn").addEventListener("click",runCapture);
$("#downloadBtn").addEventListener("click",capturePhoto);
$("#favoriteCameraBtn").addEventListener("click",()=>{if(!selectedPose)return;favorites.has(selectedPose.id)?favorites.delete(selectedPose.id):favorites.add(selectedPose.id);saveFavorites();$("#favoriteCameraBtn").textContent=favorites.has(selectedPose.id)?"♥":"♡";render();});
$("#cameraVideo").addEventListener("loadedmetadata",fitOverlayToVideo);
window.addEventListener("resize",fitOverlayToVideo);
window.addEventListener("orientationchange",fitOverlayToVideo);
document.addEventListener("visibilitychange",()=>{
  if(document.visibilityState!=="visible") return;
  setTimeout(()=>{
    if($("#cameraScreen").classList.contains("hidden")) return;
    if(performance.now()<savedRecentlyUntil) reviveAfterSaveHard();
    else ensureCameraAlive();
  },400);
});
window.addEventListener("pageshow",()=>{
  setTimeout(()=>{
    if($("#cameraScreen").classList.contains("hidden")) return;
    if(performance.now()<savedRecentlyUntil) reviveAfterSaveHard();
    else ensureCameraAlive();
  },400);
});
$(".camera-top .pose-label").addEventListener("click",registerDebugTap);
$("#closeDebugBtn").addEventListener("click",closeDebugPanel);
$("#copyDebugBtn").addEventListener("click",copyDebugInfo);
function showInfo(){if(!selectedPose)return;$("#infoTitle").textContent=selectedPose.title;$("#infoText").innerHTML=coachHtml(selectedPose);$("#infoModal").classList.remove("hidden");$("#closeInfo").focus();}
function hideInfo(){$("#infoModal").classList.add("hidden");$("#infoBtn").focus();}
$("#infoBtn").addEventListener("click",showInfo);
$("#closeInfo").addEventListener("click",hideInfo);$("#gotItBtn").addEventListener("click",hideInfo);
document.addEventListener("keydown",e=>{
  if(e.key!=="Escape")return;
  if(!$("#debugPanel").classList.contains("hidden")){closeDebugPanel();return;}
  if(!$("#shootModal").classList.contains("hidden")){closeShootPanel();return;}
  if(!$("#infoModal").classList.contains("hidden")){hideInfo();return;}
  if(!$("#overlayPanel").classList.contains("hidden")){setAdjustOpen(false);return;}
  if($("#cameraScreen").classList.contains("controls-hidden"))setControlsHidden(false);
});
Promise.all([
  fetch("data/poses.json").then(r=>{if(!r.ok)throw new Error("Could not load pose library");return r.json();}),
  fetch("data/coaching.json").then(r=>r.ok?r.json():{}).catch(()=>({}))
]).then(([data,coachData])=>{poses=data;coaching=coachData;render();}).catch(()=>{grid.innerHTML='<p class="load-error" role="alert">Pose library could not load. Please refresh the page.</p>';});
