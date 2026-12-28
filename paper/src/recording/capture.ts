import { api, get, send, toast } from '../core';
import type { KbSpeechMaterial, KbSpeechSettings, JsonResponse, CaptureState } from '../types';
import { getDevices } from '../settings/device';
import { muteForCapture } from '../shared/sound';
import worklet from './pcm.js?url&no-inline';

const rate=16_000;
function unwrap<T>(result:JsonResponse<T>):T {
  if (!result.ok) {throw new Error(result.detail);}
  return result.data;
}

export type Stream = {
  material: KbSpeechMaterial;
  elapsed:()=>number;
  analyse:(bins:Float32Array)=>void;
  finish:(action:'stop'|'pause')=>Promise<void>;
};

function report(recorderState:CaptureState['recorderState'],pending=0,failed=0) {
  api.reportCaptureState?.({recorderState,pending,failed});
}

export async function begin(folder_id:string,paused:KbSpeechMaterial|undefined,interrupted:(message:string)=>void):Promise<Stream> {
  const [device,speech]=await Promise.all([getDevices(),get<KbSpeechSettings>('/kb/settings/speech')]);
  if (speech.provider!=='local_whisper' && !speech.cloud_consent) {
    throw new Error('Review speech privacy in Settings before recording with a cloud provider.');
  }
  if (device.systemAudio && !api.systemAudioSupported) {throw new Error('Turn off computer audio to use this microphone.');}
  const sources:Array<MediaStream>=[];
  let context:AudioContext|undefined;
  let material:KbSpeechMaterial|undefined;
  let native=false;
  let ending=false;
  const release=async()=>{
    sources.forEach(stream=>stream.getTracks().forEach(track=>track.stop()));
    try {if (context && context.state!=='closed') {await context.close();}}
    finally {await muteForCapture(false);}
  };
  try {
    await muteForCapture(true);
    if (device.systemAudio) {
      const sound=await navigator.mediaDevices.getDisplayMedia({video:false,audio:true});
      sources.push(sound);
      if (!sound.getAudioTracks().length) {throw new Error('Computer audio was not available.');}
    }
    sources.push(await navigator.mediaDevices.getUserMedia({video:false,
      audio:{deviceId:device.mic?{exact:device.mic}:undefined, channelCount:1, echoCancellation:device.systemAudio}}));
    const audio=new AudioContext({sampleRate:rate});
    context=audio;
    await audio.audioWorklet.addModule(worklet);
    await audio.resume();
    const recorder=new AudioWorkletNode(audio,'paper-capture',{
      numberOfInputs:1,numberOfOutputs:1,channelCount:1,channelCountMode:'explicit',
    });
    const meter=audio.createAnalyser();
    meter.fftSize=256;
    meter.smoothingTimeConstant=0.5;
    const samples=new Uint8Array(meter.frequencyBinCount);
    const mix=audio.createGain();
    mix.gain.value=1/Math.sqrt(sources.length);
    for(const source of sources) {audio.createMediaStreamSource(source).connect(mix);}
    mix.connect(meter);
    material=paused ? await send<KbSpeechMaterial>('POST','/kb/recordings/'+paused.material_id+'/resume') :
      await send<KbSpeechMaterial>('POST','/kb/recordings',{folder_id});
    const {session_id,material_id}=material;
    const opened=unwrap(await api.openNative(session_id,rate));
    native=true;
    if (opened.transcription==='unavailable') {toast(opened.transcription_detail || 'Transcription unavailable.','error');}
    let next=opened.next_sequence, position=opened.saved_samples, saved=position;
    const inFlight=new Set<Promise<void>>();
    let failure:Error|undefined;
    function fail(message:string){
      if(failure){return;}
      failure=new Error(message);
      report('processing',inFlight.size,1);
      if(!ending) {interrupted(message);}
    }
    const unsubscribe=api.onNativeFailure(e=>{
      if(e.sessionId!==session_id){return;}
      if(e.code==='transcription_failed') {toast(e.reason || 'Transcription failed.','error');}
      else {fail('The audio stream was interrupted. Check the saved recording.');}
    });
    let resolveTail!:()=>void;
    const tail=new Promise<void>(resolve=>{resolveTail=resolve;});
    recorder.onprocessorerror=()=>{ fail('Microphone processing failed.'); resolveTail(); };
    recorder.port.onmessage=(event:MessageEvent<ArrayBuffer|'finished'>)=>{
      if(event.data==='finished'){resolveTail();return;}
      if(failure){return;}
      if(inFlight.size>=18){fail('Audio storage cannot keep up. Recording stopped.');return;}
      const pcm=event.data;
      const sent=api.sendNativeAudio(session_id,{sequence:next++,startSample:position},pcm)
        .then(reply=>{saved=Math.max(saved,unwrap(reply).saved_samples);})
        .catch(()=>fail('Audio could not be saved. Check the recording.'))
        .finally(()=>inFlight.delete(sent));
      inFlight.add(sent);
      position+=pcm.byteLength/2;
    };
    for(const stream of sources) {
      for(const track of stream.getAudioTracks()) {track.onended=()=>{
        if(!ending){interrupted('Audio device disconnected.');}
      };}
    }
    mix.connect(recorder);
    // The processor writes no output samples. Keep it in the active graph without monitoring input.
    recorder.connect(audio.destination);
    report('recording');
    return {
      material,
      elapsed:()=>Math.floor(position/rate),
      analyse(bins) {
        meter.getByteFrequencyData(samples);
        for(let i=0;i<bins.length;i++){
          const base=1+i*3;
          bins[i]=Math.max(samples[base]??0,samples[base+1]??0,samples[base+2]??0)/255;
        }
      },
      async finish(action){
        ending=true;
        report('processing',inFlight.size+1);
        let timer=0;
        try {
          recorder.port.postMessage('finish');
          await Promise.race([tail,new Promise<void>(resolve=>{
            timer=window.setTimeout(()=>{fail('Audio input did not finish in time.');resolve();},2500);
          })]);
          clearTimeout(timer);
          recorder.port.close();
          await release();
          await Promise.all(inFlight);
          const ended=unwrap(await api.endNative(session_id,action));
          if(saved!==position||ended.saved_samples<position){fail('The recording is missing audio.');}
          if(ended.transcription_detail&&!ended.transcription_complete){toast(ended.transcription_detail,'info');}
          await send('POST','/kb/recordings/'+material_id+'/'+action);
          if(failure) {throw failure;}
          report(action==='pause'?'paused':'stopped');
        } catch(error) {
          report('stopped',0,1);
          throw error;
        } finally {
          clearTimeout(timer);
          unsubscribe();
          await release();
        }
      },
    };
  } catch(error) {
    ending=true;
    await release();
    if(material && native) {await api.endNative(material.session_id,paused?'pause':'stop').catch(()=>undefined);}
    if(material && !paused) {await send('POST','/kb/recordings/'+material.material_id+'/stop').catch(()=>undefined);}
    throw error;
  }
}
