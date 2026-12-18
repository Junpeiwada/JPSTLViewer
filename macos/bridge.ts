import { formatNote } from '../src/pointNote';

const send = (data: object) => (window as any).webkit.messageHandlers.viewer.postMessage(data);
const receive = (data: object) => window.dispatchEvent(new MessageEvent('message', { data }));
const fail = (err: unknown) => send({type:'failure', message:String(err)});
window.addEventListener('error', e => fail(e.message));
window.addEventListener('unhandledrejection', e => fail(e.reason));

let name = '';
let isGltf = false;
async function read(path: string) {
  const res = await fetch(path, {cache:'no-store'});
  if (!res.ok) throw Error(path);
  return new Uint8Array(await res.arrayBuffer());
}

async function start(reload: boolean) {
  if (!reload) {
    name = new TextDecoder().decode(await read('filename'));
    isGltf = /\.glb$/i.test(name);
    const cad = /\.st(e)?p$/i.test(name) ? 'step' : /\.ig(e)?s$/i.test(name) ? 'iges' : null;
    const occt = cad ? {js:new TextDecoder().decode(await read('occt/occt-import-js.js')),
      wasm:await read('occt/occt-import-js.wasm')} : undefined;
    receive({type:'init', name, isGltf, cad, occt});
  }
  receive({type:reload ? 'reload' : 'load', data:await read('model')});
}

function share(msg: any) {
  try {
    const note = formatNote({...msg, file:name, image:'添付のプレビュー画像', kind:isGltf ? 'gltf' : 'file'});
    let raw = '';
    for (let i=0; i<msg.png.length; i+=16384) {
      raw += String.fromCharCode(...msg.png.subarray(i,i+16384));
    }
    send({type:'share', note, png:btoa(raw)});
    receive({type:'sendMarksResult', ok:true, seq:msg.seq});
  } catch (err) {
    receive({type:'sendMarksResult', ok:false, seq:msg.seq, error:String(err)});
  }
}

Object.assign(window, {
  acquireVsCodeApi: () => ({
    getState: () => undefined,
    setState: () => {},
    postMessage(msg: any) {
      switch (msg.type) {
        case 'ready': case 'reinit': void start(msg.type === 'reinit').catch(fail); break;
        case 'sendMarks': share(msg); break;
        case 'copyColor': send({type:'copy', text:msg.color}); break;
        case 'copyStlColors': send({type:'copy', text:JSON.stringify(msg.colors)}); break;
        case 'log': case 'loaded': send(msg); break;
      }
    },
  }),
});
window.addEventListener('modelchange', () => void start(true).catch(fail));
