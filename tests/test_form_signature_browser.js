'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {widgetFixture,browserRoot}=require('./browser-fixture.js');
const {BrowserInteractions}=require(path.join(browserRoot,'interactions.js'));

test('form named controls cannot turn reference signatures into DOM graphs',
 {skip:!process.env.CHROME_BIN,timeout:20000},async t=>{
 const fixture=await widgetFixture('react');let complete=false;
 const ui=new BrowserInteractions(fixture.session,{origin:fixture.origin,record:()=>{}});
 t.after(async()=>{ui.dispose();await fixture.close({preserveEvidence:!complete});});
 await ui.navigate(fixture.origin);await ui.wait('synthetic form ready',()=>ui.visible('#choice'));
 await ui.evaluate(`(()=>{
  const form=document.createElement('form');form.setAttribute('id','named-controls');
  form.innerHTML='<input name="id" value="synthetic"><input name="type" value="fixture"><button type="button">Keep</button>';
  document.body.appendChild(form);
  const input=form.elements.namedItem('id');input.syntheticFramework={stateNode:input};
  return true;
 })()`);
 assert.equal(await ui.evaluate('document.querySelector("#named-controls").id instanceof HTMLInputElement'),true);
 const first=await ui.form.inspect(),second=await ui.form.inspect();
 assert.equal(first.fields.find(f=>f.name==='id').form,second.fields.find(f=>f.name==='id').form);
 const oldRef=second.fields.find(f=>f.name==='id').form;
 await ui.evaluate(`(()=>{const s=window.__treadwayFormV3;const e=s.nodes.get(${JSON.stringify(oldRef)});
  e.signature=['FORM',document.querySelector('#named-controls input[name=id]')];return true;})()`);
 const afterLegacy=await ui.form.inspect(),replacement=afterLegacy.fields.find(f=>f.name==='id').form;
 assert.notEqual(replacement,oldRef,'legacy nonprimitive signature invalidates its saved binding');
 await assert.rejects(ui.form.call('read',{ref:oldRef}),/stale_or_unknown_reference/);
 await ui.evaluate('document.querySelector("#named-controls").setAttribute("id","renamed-controls")');
 await assert.rejects(ui.form.call('read',{ref:replacement}),/stale_or_unknown_reference/);
 assert.equal(fixture.posts.length,0,'inspection never submits the synthetic form');complete=true;
});
