'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const source=fs.readFileSync(process.env.FORM_SIGNATURE_SOURCE||path.join(__dirname,'../src/treadway/browser/browser-form.function.js'),'utf8');
function fixture(){
 class Element {get tagName(){return 'FORM';}getAttribute(name){return this.attributes[name]??null;}}
 const form=new Element();form.attributes={id:'synthetic-form'};form.labels=[];form.textContent='Synthetic';form.title='';form.isConnected=true;
 const input={};input.syntheticFramework={stateNode:input};form.id=input;form.type=input;
 const context=vm.createContext({window:{},document:{querySelectorAll:()=>[form],getElementById:()=>null},Element,crypto,location:{href:'https://example.invalid/form'}});
 const run=(command,args)=>vm.runInContext(`(${source})(${JSON.stringify(command)},${JSON.stringify(args)})`,context);
 return {run,form,context,input};
}
test('clobbered form metadata never serialises DOM graphs',()=>{
 const f=fixture(),first=f.run('locate',{selector:'form'}),second=f.run('locate',{selector:'form'});
 assert.equal(second.ref,first.ref);
 const signature=f.context.window.__treadwayFormV3.nodes.get(first.ref).signature;
 assert.equal(signature[1],'synthetic-form');assert.equal(signature.every(x=>x===null||typeof x==='string'),true);
});
test('legacy nonprimitive signatures are invalidated without serialising them',()=>{
 const f=fixture(),first=f.run('locate',{selector:'form'});
 f.context.window.__treadwayFormV3.nodes.get(first.ref).signature=['FORM',f.input];
 const next=f.run('locate',{selector:'form'});assert.notEqual(next.ref,first.ref);
 assert.throws(()=>f.run('read',{ref:first.ref}),/stale_or_unknown_reference/);
});
test('changed actual form attributes still refuse a retained reference',()=>{
 const f=fixture(),first=f.run('locate',{selector:'form'});f.form.attributes.id='changed';
 assert.throws(()=>f.run('read',{ref:first.ref}),/stale_or_unknown_reference/);
 assert.notEqual(f.run('locate',{selector:'form'}).ref,first.ref);
});
