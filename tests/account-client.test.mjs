import test from 'node:test';
import assert from 'node:assert/strict';
import {ReaderAccountClient, mountAccountWorkspace} from '../app/static/reader/account-workspace.mjs';
import {setupDOM} from './helpers/setup-dom.mjs';
import {setTimeout as nextTurn} from 'node:timers/promises';
const state=(revision=0,registered=false,presets=[])=>({registered,revision,presets,account:registered?{id:'private-account'}:null,version:1,playback:'paused'});
test('account presets require a real acknowledgement and never send private context',async()=>{
  const sent=[];
  const client=new ReaderAccountClient({request:async(path,options)=>{sent.push([path,options]);return Response.json(state(sent.length,true));}});
  assert.equal(await client.load(),true);
  assert.equal(await client.save({id:'preset-id',name:'Example',toy:'flexer',scope:'account',storyId:null,mode:'continuous',channels:{},activeChannels:['vibrate'],ceiling:0,storyText:'PRIVATE_CANARY',token:'SECRET_CANARY',running:true}),true);
  const body=JSON.parse(sent[1][1].body);
  assert.equal(body.expectedRevision,1);
  assert.equal(body.preset.ceiling,0);
  assert.deepEqual(body.preset.activeChannels,['vibrate']);
  assert.ok(!sent[1][1].body.includes('CANARY'));assert.ok(!Object.hasOwn(body.preset,'running'));
  assert.equal(client.snapshot().playback,'paused');
});
test('conflicting writes preserve the previous account snapshot until refreshed',async()=>{
  let call=0;
  const client=new ReaderAccountClient({request:async()=>++call===1?Response.json(state(4,true,[{id:'existing'}])):Response.json({error:'Refresh before saving.'},{status:409})});
  await client.load();assert.equal(await client.remove('existing'),false);
  assert.equal(client.snapshot().state,'stale');assert.equal(client.snapshot().revision,4);assert.equal(client.snapshot().presets.length,1);
});
test('account creation does not claim success when sign-in or storage fails',async()=>{
  const client=new ReaderAccountClient({request:async()=>Response.json({error:'Sign in again.'},{status:403})});
  assert.equal(await client.create(),false);assert.equal(client.snapshot().registered,false);assert.equal(client.snapshot().busy,false);
});
test('local-only reader never fabricates an account or contacts hosted persistence',async()=>{
  let requests=0;const client=new ReaderAccountClient({hosted:false,request:async()=>{requests++;throw Error();}});
  assert.equal(await client.load(),false);assert.equal(await client.create(),false);assert.equal(requests,0);assert.equal(client.snapshot().registered,false);
});

function accountDOM(){
  const dom=setupDOM(),createElement=dom.document.createElement;
  dom.document.createTextNode=text=>({textContent:text});
  dom.document.createElement=tag=>{
    const node=createElement(tag);
    node.querySelector=selector=>selector==='option[value="story"]'?node.children.find(child=>child.tagName==='OPTION'&&child.value==='story')??null:null;
    return node;
  };
  return dom;
}

test('account welcome hides only after adult confirmation and a successful registration acknowledgement',async()=>{
  const dom=accountDOM();
  let acknowledge,registered=0,stops=0,posts=0;
  const client=new ReaderAccountClient({request:async(_path,options)=>{
    if(options.method==='GET')return Response.json(state());
    posts++;return new Promise(resolve=>{acknowledge=resolve;});
  }});
  const welcomeMount=dom.make('section');
  mountAccountWorkspace({client,document:dom.document,welcomeMount,settingsMount:dom.make('div'),presetMount:dom.make('div'),
    getContext:()=>({model:'lush',channels:{},storyId:null}),onStop:()=>stops++,onRegistered:()=>registered++});
  await client.load();
  const create=welcomeMount.children[0].children.find(node=>node.textContent==='Set up saved presets');
  await create.click();
  assert.equal(posts,0,'The unchecked adult choice cannot submit registration.');
  dom.nodes.get('account-adult').checked=true;await create.click();
  assert.equal(posts,1);assert.equal(client.snapshot().busy,true);
  assert.equal(welcomeMount.hidden,false,'An in-flight request must not claim the account is ready.');
  acknowledge(Response.json(state(1,true),{status:201}));await nextTurn(0);
  assert.equal(welcomeMount.hidden,true);assert.equal(registered,1);assert.equal(stops,1);
  assert.equal(client.snapshot().registered,true);assert.equal(client.snapshot().playback,'paused');
});

function deletionFixture({beta=false,publicMode=true}={}){
  const dom=accountDOM();
  dom.document.querySelector=selector=>beta&&selector==='meta[name="satinlore-base-path"]'?{content:'/beta'}:null;
  const settings=dom.make('dialog');
  settings.id='app-settings-dialog';
  const requests=[];
  let deletions=0;
  const client=new ReaderAccountClient({request:async(path,options)=>{
    if(options.method==='GET')return Response.json(state(2,true));
    const response=Promise.withResolvers();
    requests.push({path,body:JSON.parse(options.body),respond:response.resolve});
    return response.promise;
  }});
  mountAccountWorkspace({client,document:dom.document,publicMode,settingsMount:dom.make('div'),
    getContext:()=>({model:'lush',channels:{}}),onDeleted:()=>deletions++});
  const panel=dom.nodes.get('account-delete-panel'),choice=dom.nodes.get('confirm-account-delete');
  const submit=dom.nodes.get('account-delete-confirm'),cancel=dom.nodes.get('account-delete-cancel');
  async function choose(){
    panel.open=true;
    await panel.dispatch('toggle');
    assert.equal(choice.checked,false);
    assert.equal(submit.disabled,true);
    choice.checked=true;
    await choice.dispatch('change');
    assert.equal(submit.disabled,false);
  }
  return {dom,settings,panel,choice,submit,cancel,client,choose,requests,deleted:()=>deletions};
}

test('account deletion needs fresh confirmation after dismissal, hiding and sign-out',async()=>{
  const {dom,settings,panel,choice,submit,cancel,client,choose,requests}=deletionFixture();
  await client.load();
  settings.showModal();
  for(const dismiss of [
    async()=>{await cancel.click();assert.equal(dom.document.activeElement,panel.children[0]);},
    async()=>{panel.open=false;await panel.dispatch('toggle');},
    async()=>{settings.close();settings.showModal();},
    async()=>{await settings.dispatch('cancel');},
    async()=>{dom.hide(true);dom.hide(false);},
    async()=>{client.clear();await client.load();},
  ]){
    await choose();
    await dismiss();
    assert.equal(panel.open,false);
    assert.equal(choice.checked,false);
    assert.equal(submit.disabled,true);
    await submit.dispatch('click');
    assert.equal(requests.length,0);
  }
});

test('failed deletion consumes confirmation, and a successful retry needs an acknowledgement',async()=>{
  const {settings,choice,submit,client,choose,requests,deleted}=deletionFixture();
  await client.load();
  settings.showModal();
  await choose();
  await submit.click();
  await submit.dispatch('click');
  assert.equal(requests.length,1);
  assert.equal(choice.checked,false);
  assert.equal(submit.disabled,true);
  assert.equal(deleted(),0);
  requests[0].respond(Response.json({error:'Please refresh.'},{status:409}));
  await nextTurn(0);
  assert.equal(deleted(),0);
  assert.equal(submit.disabled,true);
  await client.load();
  await choose();
  await submit.click();
  assert.equal(requests[1].path,'/api/account/delete');
  assert.deepEqual(requests[1].body,{confirm:true,expectedRevision:2});
  assert.equal(deleted(),0);
  requests[1].respond(Response.json(state(3,false)));
  await nextTurn(0);
  assert.equal(deleted(),1);
});

test('feedback management opens separately in the current reader environment',()=>{
  for(const beta of [false,true]){
    const {dom}=deletionFixture({beta});
    const link=dom.nodes.get('account-delete-feedback');
    assert.equal(link.href,(beta?'/beta':'')+'/support#data-heading');
    assert.equal(link.target,'_blank');
    assert.equal(link.rel,'noopener');
  }
  assert.equal(deletionFixture({publicMode:false}).dom.nodes.has('account-delete-feedback'),false);
});
