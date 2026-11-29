import { clampOverlay, filterPoses, resolveSavedMirror } from "./core.js";

const $ = (s) => document.querySelector(s);
const grid = $("#poseGrid");
let poses = [], coaching = {}, activeCategory = "all", activeLocation = "all", selectedPose = null;
let stream = null, facing = "environment", mirrored = false, mirrorDeliberate = false, timerSeconds = 0, timerInterval = null;
let overlayOffsetX = 0, overlayOffsetY = 0, activePointers = new Map(), pinchStartDistance = 0, pinchStartScale = 1, dragStart = null;
const favoritesKey = "posemuse-v2-favorites";
let favorites = new Set(JSON.parse(localStorage.getItem(favoritesKey) || "[]"));
const categoryNames = {standing:"Standing",seated:"Seated","half-body":"Half body",selfie:"Selfie"};
function saveFavorites(){localStorage.setItem(favoritesKey,JSON.stringify([...favorites]));}
function render(){
  const filtered = filterPoses(poses, { category: activeCategory, setting: activeLocation }, favorites);
  $("#poseCount").textContent = `${filtered.length} ${filtered.length===1?"pose":"poses"}`;
  grid.innerHTML = filtered.map(p => `
    <article class="pose-card" data-id="${p.id}" role="button" tabindex="0" aria-label="Open ${p.title} in camera">
      <button class="save-pose ${favorites.has(p.id)?"saved":""}" data-fav="${p.id}" aria-label="Save ${p.title}">${favorites.has(p.id)?"♥":"♡"}</button>
      <div class="pose-image"><img src="${p.original}" alt="${p.title}" loading="lazy"></div>
      <div class="pose-card-info"><strong>${p.title}</strong><small>${categoryNames[p.category]}</small></div>${p.ready===false?'<span class="not-ready-tag">Not ready yet</span>':''}
    </article>`).join("");
}
function toast(msg){const el=$("#toast");el.textContent=msg;el.classList.add("show");setTimeout(()=>el.classList.remove("show"),2200);}
async function openCamera(p){
  if(p.ready===false){toast("Not ready yet — please choose another pose.");return;}
  selectedPose=p;
  $("#homeScreen").classList.add("hidden");$("#cameraScreen").classList.remove("hidden");
  $("#poseOverlay").src=p.overlay;$("#poseOverlay").style.opacity=Number($("#opacityRange").value)/100;
  $("#cameraPoseTitle").textContent=p.title;
  $("#cameraPoseNumber").textContent=p.number ? `POSE ${String(p.number).padStart(2,"0")} / 30` : "POSEMUSE ORIGINAL";
  $("#favoriteCameraBtn").textContent=favorites.has(p.id)?"♥":"♡";
  $("#poseCue").textContent=coachCue(p);
  setControlsHidden(false,{focus:false});
  setAdjustOpen(false,{focus:false});
  resetControls();
  await startCamera();
}
async function startCamera(){
  if(!navigator.mediaDevices?.getUserMedia){$("#cameraStatus").textContent="Camera access isn't supported in this browser.";return;}
  try{
    if(stream) stream.getTracks().forEach(t=>t.stop());
    stream=await navigator.mediaDevices.getUserMedia({
      video:{
        facingMode:{ideal:facing},
        width:{ideal:1440},
        height:{ideal:1920},
        aspectRatio:{ideal:3/4}
      },
      audio:false
    });
    const video=$("#cameraVideo");video.srcObject=stream;await video.play();
    mirrored=facing==="user";mirrorDeliberate=false;$("#cameraVideo").classList.toggle("mirrored",mirrored);
    fitOverlayToVideo();
    $("#cameraStatus").textContent="Line yourself up with the mannequin";
  }catch(err){
    const name=err?.name||"";
    let message="Couldn't open the camera. Check permission and try again.";
    if(name==="NotAllowedError"||name==="PermissionDeniedError"||name==="SecurityError") message="Camera permission denied. Allow camera access in Safari settings, then try again.";
    else if(name==="NotFoundError"||name==="DevicesNotFoundError") message="No camera found on this device.";
    else if(name==="NotReadableError"||name==="TrackStartError") message="Camera is busy. Close other apps using it, then try again.";
    else if(name==="OverconstrainedError") message="Camera settings aren't supported. Try flipping the camera.";
    $("#cameraStatus").textContent=message;
  }
}
function fitOverlayToVideo(){
  const stage=$("#cameraStage"), video=$("#cameraVideo");
  if(!stage||!video||!video.videoWidth||!video.videoHeight) return;
  const stageWidth=stage.clientWidth, stageHeight=stage.clientHeight;
  if(!stageWidth||!stageHeight) return;
  const scale=Math.min(stageWidth/video.videoWidth,stageHeight/video.videoHeight);
  stage.style.setProperty("--video-content-width",`${video.videoWidth*scale}px`);
  stage.style.setProperty("--video-content-height",`${video.videoHeight*scale}px`);
}
function coachCue(p){
  const c=coaching[p.id]||{};
  return (c.cues||[]).slice(0,2).join(" · ");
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
  if(stream){stream.getTracks().forEach(t=>t.stop());stream=null;}
  if(timerInterval)clearInterval(timerInterval);
  setControlsHidden(false,{focus:false});
  setAdjustOpen(false,{focus:false});
  $("#cameraScreen").classList.add("hidden");$("#homeScreen").classList.remove("hidden");
}
function resetControls(){
  $("#opacityRange").value=45;$("#scaleRange").value=100;$("#rotationRange").value=0;
  $("#opacityValue").textContent="45%";$("#scaleValue").textContent="100%";$("#rotationValue").textContent="0°";
  overlayOffsetX=0;overlayOffsetY=0;activePointers.clear();
  $("#poseOverlay").style.height="";$("#poseOverlay").style.width="";$("#poseOverlay").style.clipPath="none";
  $("#poseOverlay").style.transform="translate(calc(-50% + 0px),calc(-50% + 0px)) scale(1) rotate(0deg)";
  mirrored=false;mirrorDeliberate=false;$("#cameraVideo").classList.remove("mirrored");$("#mirrorBtn").setAttribute("aria-pressed","false");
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
  // Save the full camera frame at its real size. Do not stretch it to the screen shape.
  const canvas=document.createElement("canvas");
  canvas.width=video.videoWidth;canvas.height=video.videoHeight;
  const ctx=canvas.getContext("2d");
  const doMirror=resolveSavedMirror({ mirrored, mirrorDeliberate });
  if(doMirror){ctx.translate(canvas.width,0);ctx.scale(-1,1);}
  ctx.drawImage(video,0,0,canvas.width,canvas.height);
  canvas.toBlob(blob=>{
    if(!blob){toast("Couldn't prepare the photo.");return;}
    const url=URL.createObjectURL(blob),a=document.createElement("a");
    a.href=url;a.download=`PoseMuse-${selectedPose.id}.jpg`;a.click();
    setTimeout(()=>URL.revokeObjectURL(url),3000);toast("Photo saved to your downloads.");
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
  timerInterval=setInterval(()=>{remaining--;if(remaining<=0){clearInterval(timerInterval);$("#cameraStatus").textContent="Line yourself up with the mannequin";capturePhoto();}else $("#cameraStatus").textContent=`Photo in ${remaining}…`;},1000);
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
$("#opacityRange").addEventListener("input",updateOverlay);$("#scaleRange").addEventListener("input",updateOverlay);$("#rotationRange").addEventListener("input",updateOverlay);
$("#switchCameraBtn").addEventListener("click",async()=>{facing=facing==="environment"?"user":"environment";await startCamera();});
$("#mirrorBtn").addEventListener("click",e=>{mirrored=!mirrored;mirrorDeliberate=true;$("#cameraVideo").classList.toggle("mirrored",mirrored);e.currentTarget.setAttribute("aria-pressed",String(mirrored));toast(mirrored?"Preview mirrored":"Preview normal");});
$("#resetBtn").addEventListener("click",()=>{resetControls();toast("Overlay adjustments reset");});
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
function showInfo(){if(!selectedPose)return;$("#infoTitle").textContent=selectedPose.title;$("#infoText").innerHTML=coachHtml(selectedPose);$("#infoModal").classList.remove("hidden");$("#closeInfo").focus();}
function hideInfo(){$("#infoModal").classList.add("hidden");$("#infoBtn").focus();}
$("#infoBtn").addEventListener("click",showInfo);
$("#closeInfo").addEventListener("click",hideInfo);$("#gotItBtn").addEventListener("click",hideInfo);
document.addEventListener("keydown",e=>{
  if(e.key!=="Escape")return;
  if(!$("#infoModal").classList.contains("hidden")){hideInfo();return;}
  if(!$("#overlayPanel").classList.contains("hidden")){setAdjustOpen(false);return;}
  if($("#cameraScreen").classList.contains("controls-hidden"))setControlsHidden(false);
});
Promise.all([
  fetch("data/poses.json").then(r=>{if(!r.ok)throw new Error("Could not load pose library");return r.json();}),
  fetch("data/coaching.json").then(r=>r.ok?r.json():{}).catch(()=>({}))
]).then(([data,coachData])=>{poses=data;coaching=coachData;render();}).catch(()=>{grid.innerHTML='<p class="load-error" role="alert">Pose library could not load. Please refresh the page.</p>';});
