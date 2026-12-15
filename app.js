/* tiendas IKEA. — versión online compartida (GitHub Pages + Supabase) */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const $$ = sel => [...document.querySelectorAll(sel)];
  const escapeHtml = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const normalize = v => String(v).trim().toLocaleLowerCase('es');
  const cfg = window.TIENDAS_CONFIG || {};
  const validConfig = /^https:\/\/[a-z0-9.-]+\.supabase\.co\/?$/i.test(cfg.supabaseUrl || '') &&
                      isPublicKey(cfg.supabaseKey);
  function isPublicKey(key) {
    if (typeof key !== 'string') return false;
    if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return true;
    try { return JSON.parse(atob(key.split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))).role === 'anon'; }
    catch { return false; }
  }
  const makeId = () => window.crypto?.randomUUID?.() || String(Date.now()) + Math.random().toString(36).slice(2);
  let client = null, data = null, rowRevision = 0, connected = false, editor = false, user = null;
  let busy = false, activeTab = 'control', filter = 'all', modalCallback = null;
  let authGeneration = 0, refreshGeneration = 0;
  let lastSync = 0, lastError = '', lastPresentationSig = null;
  let timerToast;

  function toast(msg, bad = false) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast visible' + (bad ? ' error' : '');
    clearTimeout(timerToast); timerToast = setTimeout(() => t.className = 'toast', 5500);
  }
  function emptyState() {
    return {format:'sorteo-centros-compartido', schema:3, revision:1, name:'FY27 · DG SPAIN MEETING',
      centers:[],rounds:[],undone_ids:[],carry_names:[],events:[],last_change_at:null,last_action_id:'inicio'};
  }
  function validate(x) {
    if (!x || !Array.isArray(x.centers) || !Array.isArray(x.rounds)) return false;
    if (x.centers.some(n => typeof n !== 'string' || !n.trim()) ||
        new Set(x.centers.map(normalize)).size !== x.centers.length) return false;
    if (x.centers.some(n => n !== n.trim())) return false;
    const ids = new Set();
    for (const r of x.rounds) {
      if (!r || !Number.isSafeInteger(r.id) || r.id < 1 || ids.has(r.id) ||
          !Number.isSafeInteger(r.number) || r.number < 1 ||
          !['selected','undone'].includes(r.status) || typeof r.imported !== 'boolean' ||
          typeof r.occurred_at !== 'string' ||
          !Array.isArray(r.names) || r.names.length < 1 || r.names.length > 3 ||
          r.names.some(n => !x.centers.includes(n)) || new Set(r.names).size !== r.names.length) return false;
      ids.add(r.id);
      for (const field of ['carried_in','carry_out']) {
        const names = r[field] ?? [];
        if (!Array.isArray(names) || names.length > 2 || new Set(names).size !== names.length ||
            names.some(n => !(field==='carry_out' ? x.centers : r.names).includes(n))) return false;
      }
      if (r.imported && r.status === 'undone') return false;
    }
    if (x.events !== undefined && !Array.isArray(x.events)) return false;
    const undone = x.undone_ids ?? [];
    if (!Array.isArray(undone) || new Set(undone).size !== undone.length ||
        undone.some(id => !x.rounds.some(r => r.id === id && r.status === 'undone'))) return false;
    if (x.carry_names !== undefined && !Array.isArray(x.carry_names)) return false;
    const known = new Set(x.centers.map(normalize));
    const used = new Set(); let prev = null, older = null;
    for (const r of x.rounds.filter(r => r.status === 'selected')) {
      if (!r || !Number.isInteger(r.number) || !Array.isArray(r.names) || r.names.length < 1 || r.names.length > 3) return false;
      if (r.number !== (prev?.number || 0) + 1 || (r.imported && prev && !prev.imported)) return false;
      if ((r.carry_out||[]).some(n=>!r.names.includes(n) && (r.imported || !prev?.names.includes(n)))) return false;
      const retained = Array.isArray(r.carried_in) ? r.carried_in.map(normalize) : [];
      if (retained.length > 2 || new Set(retained).size !== retained.length) return false;
      if (r.names.some(n => typeof n !== 'string' || !known.has(normalize(n))) ||
          new Set(r.names.map(normalize)).size !== r.names.length) return false;
      for (const name of r.names) {
        const k = normalize(name), wasUsed = used.has(k);
        if (wasUsed && (!retained.includes(k) || !(prev?.names.includes(name) || (prev && !prev.imported && older?.names.includes(name) && prev.carry_out?.includes(name))))) return false;
        if (!wasUsed && retained.includes(k)) return false;
        used.add(k);
      }
      older=prev; prev = r;
    }
    const carry = Array.isArray(x.carry_names) ? x.carry_names : [];
    if (carry.length > 2 || new Set(carry.map(normalize)).size !== carry.length) return false;
    if (carry.some(n => !prev || !(prev.names.includes(n) || (!prev.imported && older?.names.includes(n))))) return false;
    return true;
  }
  function snapshot(db) {
    const selected = db.rounds.filter(r => r.status === 'selected');
    const used = new Map();
    for (const r of selected) for (const n of r.names) if (!used.has(normalize(n))) used.set(normalize(n),r);
    const last = selected.at(-1) || null;
    const current = last && !last.imported ? last : null;
    const previous = current ? (selected.at(-2)||null) : last;
    const carry = db.carry_names || [];
    const pending = db.centers.filter(n => !used.has(normalize(n)));
    const toDraw = Math.min(3-carry.length, pending.length);
    return {selected,last,current,previous,carry,pending,used,total:db.centers.length,
      countUsed:used.size,canUndo:!!current,canRedo:(db.undone_ids||[]).length>0,
      nextRound:(last?.number||0)+1,toDraw,canDraw:toDraw>0};
  }
  function randBelow(max){
    if(!Number.isInteger(max)||max<1)throw Error('Rango aleatorio inválido');
    const arr=new Uint32Array(1), ceiling=4294967296-4294967296%max;
    do{crypto.getRandomValues(arr);}while(arr[0]>=ceiling);return arr[0]%max;
  }
  function randomSelect(arr, n) {
    const temp=[...arr]; for(let i=0;i<n;i++){const j=i+randBelow(temp.length-i);[temp[i],temp[j]]=[temp[j],temp[i]];}
    return temp.slice(0,n);
  }
  function evolve(db, action, value) {
    const s = snapshot(db), now = new Date().toISOString();
    db.carry_names ||= [];db.undone_ids ||= [];db.events ||= [];
    if(action === 'draw'){
      if(!s.canDraw)throw Error('No quedan tiendas disponibles para sortear.');
      const retained=s.carry;
      const newbies=randomSelect(s.pending,s.toDraw);
      const names=[...retained,...newbies];
      db.rounds.push({id:Math.max(0,...db.rounds.map(r=>Number(r.id)||0))+1,number:s.nextRound,
        names,carried_in:[...retained],carry_out:[],occurred_at:now,status:'selected',imported:false});
      db.carry_names=[];db.undone_ids=[];
      db.events.push({action:'draw',timestamp:now,detail:'Ronda '+s.nextRound+': '+names.join(' / ')+(retained.length?' (mantenidas: '+retained.join(', ')+')':'')});
    } else if (action === 'carry') {
      if(!s.last) throw Error('Primero debes realizar una extracción nueva.');
      if(typeof value !== 'string' || !(s.last.names.includes(value)||s.previous?.names.includes(value)))throw Error('Esta tienda no está en la ronda actual.');
      let next=[...s.carry];
      if(next.includes(value))next=next.filter(n=>n!==value);
      else {if(next.length>=2)throw Error('Puedes mantener un máximo de dos tiendas para la siguiente ronda.');next.push(value);}
      db.carry_names=next;s.last.carry_out=[...next];db.undone_ids=[];
      db.events.push({action:'carry',timestamp:now,detail:value+(next.includes(value)?' mantenida':' deja de estar mantenida')});
    } else if (action === 'undo') {
      if(!s.canUndo)throw Error('No hay una extracción nueva para deshacer.');
      const removed=s.current;removed.status='undone';db.undone_ids.push(removed.id);
      const previous=db.rounds.filter(r=>r.status==='selected').at(-1);
      db.carry_names=previous?[...(removed.carried_in||[])]:[];
      if(previous)previous.carry_out=[...db.carry_names];
      db.events.push({action:'undo',timestamp:now,detail:'Ronda '+removed.number});
    } else if (action === 'redo') {
      const target=db.rounds.find(r=>r.id===db.undone_ids.at(-1));
      if(!target || target.status!=='undone')throw Error('No hay una ronda deshecha para rehacer.');
      if((target.carried_in||[]).join('|')!==s.carry.join('|'))throw Error('Las tiendas mantenidas han cambiado.');
      const expected=[...s.carry,...target.names.filter(n=>!(target.carried_in||[]).includes(n))];
      if(expected.some(n=>!s.carry.includes(n)&&!s.pending.includes(n)))throw Error('Una tienda ya salió en otra extracción.');
      target.status='selected';db.undone_ids.pop();db.carry_names=[...(target.carry_out||[])];
      db.events.push({action:'redo',timestamp:now,detail:'Ronda '+target.number});
    } else throw Error('Operación desconocida');
    db.revision=(db.revision||0)+1;db.last_change_at=now;db.last_action_id=makeId();
    if(!validate(db))throw Error('La operación produciría un historial no válido.');
    return db;
  }
  function fmtDate(s){if(!s)return '—';if(s.includes('/')&&!s.includes('T'))return s;
    const d=new Date(s);return isNaN(+d)?s:new Intl.DateTimeFormat('es-ES',{dateStyle:'short',timeStyle:'short'}).format(d);
  }
  function makeCard(name,index,s,forPresentation){
    const retained = name && s.current?.carried_in?.includes(name);
    const keeping = name && s.carry.includes(name);
    const canMark = !!name && !!s.current;
    const selector=canMark ? `<button type="button" class="carry-button${keeping?' is-kept':''}" data-carry-index="${index}" ${!editor?'hidden':''} title="${keeping?'Retirar de la siguiente ronda':'Mantener para la siguiente ronda'}">${keeping?'✓ Se mantiene':'↪ Mantener siguiente ronda'}</button>` : '';
    const tag=keeping?'<span class="carry-tag">SE MANTIENE</span>':retained?'<span class="carry-tag">MANTENIDA</span>':'';
    if(forPresentation){
      return `<div class="present-card ${name?'':'placeholder'}"><small>TIENDA ${String(index+1).padStart(2,'0')}</small><strong>${name?escapeHtml(name):'—'}</strong>${tag}${selector}</div>`;
    }
    return `<div class="draw-card ${name?'':'is-placeholder'}"><div class="draw-index"><span>TIENDA ${String(index+1).padStart(2,'0')}</span></div><div><h3>${name?escapeHtml(name):'—'}</h3><div class="draw-sublabel">${name?(retained?'Mantenida de la ronda anterior':'Seleccionada para presentar'):'Pendiente de sorteo'}</div></div>${tag}${selector}</div>`;
  }
  function render() {
    const presentation=location.hash !== '#panel';
    document.body.classList.toggle('is-presentation',presentation);
    $('adminApp').hidden=presentation;$('presentation').hidden=!presentation;
    const s = snapshot(data || emptyState());
    const current=s.current; const displayed=current?.names||[];
    const number=current?current.number:s.nextRound;
    $('presentationRound').textContent=`RONDA ${String(number).padStart(2,'0')}`;
    $('roundLabel').textContent=`RONDA ${String(number).padStart(2,'0')}`;
    $('drawRoundChip').textContent=`RONDA ${String(number).padStart(2,'0')}`;
    $('presentationEvent').textContent='FY27 · DG SPAIN MEETING';
    $('presentationTitle').innerHTML='LOS PRÓXIMOS EN<br>PRESENTAR SERÁN:';
    const sig=JSON.stringify([displayed,s.carry,s.current?.carried_in,editor]);
    if(lastPresentationSig!==sig){
      $('presentationCards').innerHTML=[0,1,2].map(i=>makeCard(displayed[i],i,s,true)).join('');
      $('drawArea').innerHTML=[0,1,2].map(i=>makeCard(displayed[i],i,s,false)).join('');
      lastPresentationSig=sig;
    }
    const previous=s.previous;
    const prevHtml=previous?previous.names.map(n=>`<strong>${escapeHtml(n)}</strong>`).join('<i class="previous-divider">·</i>'):'<span>Sin ronda anterior</span>';
    $('presentationLast').innerHTML='<span>RONDA ANTERIOR</span>'+prevHtml;
    $('lastFinished').innerHTML=previous?previous.names.map(n=>`<span class="last-pill">${escapeHtml(n)}</span>`).join(''):'<span class="last-placeholder">—</span>';
    $('metricTotal').textContent=s.total;$('metricSelected').textContent=s.countUsed;
    $('metricRemaining').textContent=s.pending.length;$('metricRounds').textContent=s.selected.length;
    $('presentationPending').textContent=s.pending.length+' PENDIENTES';
    $('presentationDone').textContent=s.countUsed+' YA SELECCIONADAS';
    const percent=s.total?Math.round(s.countUsed*100/s.total):0;
    $('progressPercent').textContent=percent+'%';$('progressFill').style.width=percent+'%';
    $('progressSelected').textContent=s.countUsed;$('progressTotal').textContent=s.total;
    const n=s.toDraw;
    const buttonLabel=s.canDraw?(n?`Sortear ${n} ${n===1?'tienda':'tiendas'}`:'Continuar con mantenidas'):'Sorteo completado';
    $('drawButton').querySelector('strong').textContent=buttonLabel;
    $('presentDrawButton').querySelector('.present-draw-label').textContent=buttonLabel;
    $('actionNote').textContent=s.carry.length?`${s.carry.length} mantenida(s) · ${n} nueva(s)`:'Hasta 3 tiendas por ronda';
    $('historySummary').textContent=s.selected.length+' rondas válidas · '+s.countUsed+' tiendas diferentes seleccionadas';
    if(activeTab==='history')renderHistory();if(activeTab==='centers')renderCenters();
    updateControls();
  }
  function renderHistory() {
    const rounds=[...(data?.rounds||[])].reverse();
    $('historyList').innerHTML=rounds.map(r=>{
      const kept=(r.carried_in||[]).length?` · Mantenidas: ${r.carried_in.map(escapeHtml).join(', ')}`:'';
      const outgoing=(r.carry_out||[]).length?` · Pasan a la siguiente: ${r.carry_out.map(escapeHtml).join(', ')}`:'';
      return `<article class="history-card ${r.status==='undone'?'is-undone':''}"><div class="history-index"><small>RONDA</small><strong>${String(r.number).padStart(2,'0')}</strong></div><div class="history-details"><div class="history-names">${r.names.map(n=>`<span>${escapeHtml(n)}</span>`).join('<b>+</b>')}</div><div class="history-meta">${escapeHtml(fmtDate(r.occurred_at))}${r.imported?' · Importada del Excel':''}${kept}${outgoing}</div></div><span class="status-tag ${r.status}">${r.status==='undone'?'Deshecha':'Seleccionada'}</span></article>`;
    }).join('')||'<p>No hay extracciones todavía.</p>';
  }
  function renderCenters(){
    const s=snapshot(data||emptyState());
    $('countAll').textContent=s.total;$('countPending').textContent=s.pending.length;$('countUsed').textContent=s.countUsed;
    $$('[data-filter]').forEach(b=>b.classList.toggle('selected',b.dataset.filter===filter));
    const rows=(data?.centers||[]).map(n=>({name:n,status:s.used.has(normalize(n))?'used':'pending',round:s.used.get(normalize(n))?.number}));
    const filtered=rows.filter(r=>filter==='all'||r.status===filter).sort((a,b)=>a.name.localeCompare(b.name,'es'));
    $('centersList').innerHTML=filtered.map((r,i)=>`<div class="center-row"><span class="center-ord">${String(i+1).padStart(2,'0')}</span><span class="center-name">${escapeHtml(r.name)}</span><span class="center-status ${r.status==='used'?'used':''}">${r.status==='used'?'✓ Seleccionada':'○ Pendiente'}</span><span class="center-round">${r.round?'Ronda '+r.round:'—'}</span></div>`).join('');
  }
  function renderCarry(current,s){
    const el=$, norm=normalize, esc=escapeHtml, writeEnabled=editor&&connected, isListed=(n,list)=>list.includes(n);
    const panel=el('carryPanel');
    panel.hidden=!current;
    if(!current)return;
    const kept=s.carry;
    const sourceRound=String(current.number).padStart(2,'0');
    el('carrySource').textContent='· RONDA '+sourceRound;
    el('carryTitle').textContent=current.imported?'¿Alguna tienda de la ronda anterior no ha presentado?':'¿Alguna tienda no ha presentado?';
    el('carryDescription').textContent=current.imported
      ?'La ronda '+sourceRound+' aparece abajo como «Ronda anterior». Marca aquí una o dos tiendas que no llegaron a presentar. Se conservarán para el próximo sorteo.'
      :'Marca hasta dos tiendas que no hayan presentado, ya sean de esta ronda o de la anterior. Se conservarán para el siguiente sorteo.';
    el('carryCounter').textContent=kept.length+' de 2';
    const currentOptions=current.names.map((n,i)=>({name:n,index:i,source:'last',round:current.number}));
    const previousOptions=current.imported?[]:(s.previous?.names??[])
      .map((n,i)=>({name:n,index:i,source:'previous',round:s.previous.number}))
      .filter(o=>!current.names.some(n=>norm(n)===norm(o.name)));
    el('carryOptions').innerHTML=[...currentOptions,...previousOptions].map(o=>{
      const active=isListed(o.name,kept),disabled=!writeEnabled||busy||(!active&&kept.length===2);
      const origin=o.source==='previous'?'De la ronda anterior · '+String(o.round).padStart(2,'0'):'Ronda '+String(o.round).padStart(2,'0');
      return `<button type="button" class="carry-option ${active?'is-kept':''}" data-carry-source="${o.source}" data-carry-index="${o.index}" aria-pressed="${active}" ${disabled?'disabled':''} title="${!writeEnabled?'Habilita la edición para modificar la selección.':active?'Quitar de las tiendas mantenidas':kept.length===2?'Máximo dos tiendas':''}"><span class="carry-symbol">${active?'✓':'+'}</span><span class="carry-text"><strong>${esc(o.name)}</strong><small>${active?'✓ Se mantiene · '+origin:origin}</small></span></button>`;
    }).join('');
    el('carryInfo').textContent=kept.length?`${kept.length} ${kept.length===1?'tienda se mantendrá':'tiendas se mantendrán'} · En la próxima ronda se ${s.toDraw===1?'sorteará 1 tienda nueva':`sortearán ${s.toDraw} tiendas nuevas`}.`:'Si ninguna tienda se mantiene, el próximo sorteo elegirá hasta 3 tiendas nuevas.';
  }
  function updateControls() {
    const view=snapshot(data||emptyState()); renderCarry(view.last,view);
    const s=snapshot(data||emptyState());
    $('hintText').textContent=!connected?'Sin conexión a la base de datos compartida.':
      !editor?'Puedes consultar los resultados; inicia sesión con una cuenta autorizada para editar.':
      !s.canDraw?'No quedan tiendas pendientes.':'Puedes marcar hasta dos tiendas para mantenerlas en la siguiente ronda.';
    $('drawButton').disabled = !connected||!editor||busy||!s.canDraw;
    $('presentDrawButton').disabled=$('drawButton').disabled;
    $('undoButton').disabled=!connected||!editor||busy||!s.canUndo;
    $('redoButton').disabled=!connected||!editor||busy||!s.canRedo;
    $('editButton').hidden=editor;
    $('presentEditButton').hidden=!editor;
    $('signOutButton').hidden=!user;
    $('importButton').hidden=!editor;
    $('modeLabel').textContent=editor?(connected?'EDICIÓN ACTIVA':'EDICIÓN SIN CONEXIÓN'):user?'SIN PERMISO DE EDICIÓN':'SOLO CONSULTA';
    $('modeLabel').classList.toggle('edit',editor);
    $('fileLabel').textContent='V13 · Base de datos online · Supabase';
    $('syncedLabel').textContent=!validConfig?'Configura config.js para conectar Supabase':
      !connected?'Sin conexión · '+(lastError||'Conectando…'):
      `Sincronizado · versión ${rowRevision} · ${new Intl.DateTimeFormat('es-ES',{hour:'2-digit',minute:'2-digit',second:'2-digit'}).format(new Date(lastSync))}`;
    const c=$('connection');c.classList.toggle('offline',!connected);
    c.innerHTML='<i></i> '+(connected?'Sorteo online · sincronizado':'Sorteo sin conexión');
  }
  async function refresh(force=false){
    if(!client||busy||!editor)return;
    const generation = ++refreshGeneration;
    try{
      const {data:rows,error}=await client.from('sorteo_state').select('revision,state,updated_at').eq('id',1).single();
      if (generation !== refreshGeneration || busy) return;
      if(error)throw error;if(!validate(rows.state))throw Error('La base de datos contiene un historial inválido.');
      if(force||!data||rows.revision!==rowRevision){data=rows.state;rowRevision=rows.revision;lastPresentationSig=null;render();}
      connected=true;lastSync=Date.now();lastError='';updateControls();
    }catch(e){if(generation !== refreshGeneration || busy)return;connected=false;lastError=e.message;if(e.code==='PGRST116'||e.code==='42501'||e.code==='PGRST301')lock('Sesión no válida.');updateControls();}
  }
  function lock(message=''){
    ++refreshGeneration;editor=false;connected=false;data=null;rowRevision=0;lastPresentationSig=null;
    modalCallback=null;
    if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});
    if($('modal').open)$('modal').close();
    document.body.classList.toggle('locked',true);
    if(!$('loginModal').open)$('loginModal').showModal();
    $('loginError').textContent=message;
    render();
  }
  async function refreshAuth(session){
    const generation=++authGeneration;
    user=session?.user||null;
    if(!user){lock();return;}
    try{
      const {data:allowed,error}=await client.rpc('is_sorteo_editor');
      if(generation!==authGeneration)return;
      if(error||allowed!==true){lock('No se pudo verificar el acceso.');return;}
      editor=true;
      await refresh(true);
      if(generation!==authGeneration)return;
      if(!connected){lock('No se pudo conectar. Inténtalo de nuevo.');return;}
      $('loginPassword').value='';
      $('loginModal').close();
      document.body.classList.toggle('locked',false);
      render();
    }catch{if(generation===authGeneration)lock('No se pudo conectar con el servidor.');}
  }
  async function save(next,oldRevision){
    if (!validate(next)) throw Error('El historial no es válido.');
    const {data:rows,error}=await client.from('sorteo_state')
      .update({state:next,revision:oldRevision+1,updated_at:new Date().toISOString()})
      .eq('id',1).eq('revision',oldRevision).select('revision,state');
    if(error)throw error;
    if(!rows?.length)throw Error('Otra persona ha modificado el sorteo. Se mostrarán los datos más recientes; vuelve a intentarlo.');
    return rows[0];
  }
  async function commit(action,value){
    if(!editor||!connected||busy)return;
    busy=true;++refreshGeneration;updateControls();
    try{
      const next=evolve(structuredClone(data),action,value);
      const saved=await save(next,rowRevision);
      data=saved.state;rowRevision=saved.revision;connected=true;lastSync=Date.now();
      lastPresentationSig=null;render();
      toast(action==='draw'?'Extracción guardada para todos.':action==='carry'?'Se ha actualizado la tienda mantenida.':action==='undo'?'Última extracción deshecha.':'Extracción recuperada.');
    }catch(e){toast(e.message,true);}
    finally{busy=false;await refresh(true);updateControls();}
  }
  function ask(title,body,fn){
    $('modalBody').innerHTML=`<h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p>`;
    modalCallback=fn;$('modal').showModal();
  }
  async function signOut(){
    ++authGeneration;user=null;lock();
    const {error}=await client.auth.signOut({scope:'local'});
    if(error)$('loginError').textContent='No se pudo cerrar la sesión. Revisa la conexión.';
  }
  async function loginSend(e){
    e.preventDefault();
    if(!client){$('loginError').textContent='No hay conexión con el servidor.';return;}
    const name=$('loginName').value.trim().toLowerCase();
    $('loginSubmit').disabled=true;
    $('loginError').textContent='';
    try{
      if(!/^[a-z0-9_-]+$/.test(name))throw Error();
      const {error}=await client.auth.signInWithPassword({email:name+'@tiendas-ikea.invalid',password:$('loginPassword').value});
      if(error)throw error;
    }catch{$('loginError').textContent='No se pudo entrar. Comprueba el usuario y la contraseña.';}
    finally{$('loginPassword').value='';$('loginSubmit').disabled=false;}
  }
  function download(name,body,type){
    const a=document.createElement('a'),url=URL.createObjectURL(new Blob([body],{type}));
    a.href=url;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),3000);
  }
  function csvCell(v){
    let str=String(v??''); if(/^[=+@\-]/.test(str))str="'"+str;
    return /[;"\r\n]/.test(str)?'"'+str.replace(/"/g,'""')+'"':str;
  }
  function exportCsv(type){
    if(!data)return;
    const s=snapshot(data);
    const rows=type==='history'?
      [['Ronda','Tienda 1','Tienda 2','Tienda 3','Mantenidas','Fecha','Estado'],...data.rounds.map(r=>[r.number,...[0,1,2].map(i=>r.names[i]||''),(r.carried_in||[]).join(' / '),fmtDate(r.occurred_at),r.status])]:
      [['Tienda','Estado','Ronda'],...data.centers.map(n=>[n,s.used.has(normalize(n))?'Seleccionada':'Pendiente',s.used.get(normalize(n))?.number||''])];
    download('tiendas_ikea_'+type+'.csv','\uFEFF'+rows.map(r=>r.map(csvCell).join(';')).join('\r\n'),'text/csv;charset=utf-8');
  }
  function backup(){if(!data)return;download('tiendas_ikea_historial_'+new Date().toISOString().slice(0,10)+'.json',JSON.stringify(data,null,2)+'\n','application/json');}
  function parseImport(text) {
    text=text.trim();let parsed;
    if(text.startsWith('{'))parsed=JSON.parse(text);
    else {
      const match=text.match(/^window\.__SORTEO_TIENDAS_DATA__\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
      if(!match)throw Error('Formato JS desconocido. Importa el JSON o sorteo_datos.js anterior.');
      parsed=JSON.parse(match[1]);
    }
    if(parsed.carry_names===undefined){
      for(const r of parsed.rounds){
        r.carried_in ??= r.retained_names ?? [];
        r.carry_out ??= r.next_keep ?? [];
      }
      parsed.carry_names=parsed.rounds.filter(r=>r.status==='selected').at(-1)?.carry_out??[];
    }
    for(const r of parsed.rounds){delete r.next_keep;delete r.retained_names;}
    if(!validate(parsed))throw Error('El historial importado no es válido.');
    return parsed;
  }
  async function importFile(e){
    const f=e.target.files[0];e.target.value='';if(!f||!editor||!connected||busy)return;
    try{
      if(f.size>1_000_000)throw Error('El archivo supera 1 MB.');
      const parsed=parseImport(await f.text());
      const current=snapshot(data||emptyState());
      const importRevision = rowRevision;
      ask('¿Importar este historial?',`Se importarán ${parsed.centers.length} tiendas y ${parsed.rounds.filter(r=>r.status==='selected').length} rondas. Se reemplazarán los datos online actuales (${current.selected.length} rondas). Descarga una copia antes si quieres conservarlos.`,async()=>{
        if(!editor||busy)return;
        busy=true;updateControls();
        try{
          if (rowRevision !== importRevision) throw Error('El sorteo cambió mientras confirmabas. Revisa los datos y vuelve a importar.');
          backup();
          const newState=structuredClone(parsed);newState.last_action_id=makeId();newState.last_change_at=new Date().toISOString();
          const row=await save(newState,importRevision);
          data=row.state;rowRevision=row.revision;lastPresentationSig=null;render();toast('Historial importado y sincronizado.');
        }catch(ex){toast(ex.message,true);}finally{busy=false;await refresh(true);}
      });
    }catch(err){toast(err.message,true);}
  }
  function changeTab(tab){activeTab=tab;$$('.tab-panel').forEach(p=>p.hidden=p.id!=='tab-'+tab);
    $$('[data-tab]').forEach(b=>b.classList.toggle('is-active',b.dataset.tab===tab));render();}
  function cardClick(ev){const b=ev.target.closest('[data-carry-index]');
    if(!b||!editor||!data)return;
    const s=snapshot(data),name=s.current?.names[Number(b.dataset.carryIndex)];if(name)commit('carry',name);
  }
  async function init() {
    $('backToPanel').onclick=()=>{location.hash='#panel';changeTab('control');};
    $$('[data-tab]').forEach(b=>b.onclick=()=>{location.hash='#panel';changeTab(b.dataset.tab);});
    $$('[data-filter]').forEach(b=>b.onclick=()=>{filter=b.dataset.filter;renderCenters();});
    $('drawButton').onclick=()=>commit('draw');$('presentDrawButton').onclick=()=>commit('draw');
    $('undoButton').onclick=()=>ask('¿Deshacer extracción?','Esta ronda dejará de contar y sus tiendas nuevas volverán a estar pendientes.',()=>commit('undo'));
    $('redoButton').onclick=()=>commit('redo');
    $('carryOptions').onclick=e=>{
      const b=e.target.closest('button');if(!b||!data)return;
      const s=snapshot(data),r=b.dataset.carrySource==='previous'?s.previous:s.last;
      if(r)commit('carry',r.names[Number(b.dataset.carryIndex)]);
    };
    $('drawArea').addEventListener('click',cardClick);$('presentationCards').addEventListener('click',cardClick);
    $('presentEditButton').onclick=signOut;
    $('signOutButton').onclick=signOut;$('loginForm').addEventListener('submit',loginSend);
    $('loginModal').addEventListener('cancel',e=>e.preventDefault());lock();
    $('downloadBackup').onclick=backup;
    $('exportHistory').onclick=e=>{e.preventDefault();exportCsv('history');};
    $('exportCenters').onclick=e=>{e.preventDefault();exportCsv('centers');};
    $('importButton').onclick=()=>$('importFile').click();$('importFile').onchange=importFile;
    $('fullScreenButton').onclick=()=>document.fullscreenElement?document.exitFullscreen():$('presentation').requestFullscreen().catch(e=>toast(e.message,true));
    $('modalForm').addEventListener('submit',async e=>{e.preventDefault();const cb=modalCallback;modalCallback=null;$('modal').close();if(cb)await cb();});
    $('modalCancel').onclick=()=>$('modal').close();$('modalClose').onclick=()=>$('modal').close();
    window.addEventListener('hashchange',render);
    render();
    if(!validConfig){lastError='Faltan credenciales públicas de configuración';updateControls();return;}
    if(!window.supabase?.createClient){lastError='No se pudo cargar la biblioteca de Supabase';updateControls();toast(lastError,true);return;}
    client=window.supabase.createClient(cfg.supabaseUrl.replace(/\/$/,''),cfg.supabaseKey.trim(),{detectSessionInUrl:false});
    const {data:sessionData}=await client.auth.getSession();await refreshAuth(sessionData?.session);
    client.auth.onAuthStateChange((event, session)=>{
      if(event!=='INITIAL_SESSION')setTimeout(()=>{refreshAuth(session);},0);
    });
    setInterval(()=>{if(!document.hidden)refresh();},3000);
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh(true);});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
  // Contrato pequeño para pruebas locales, sin exponer acciones privilegiadas en producción.
  if(location.hostname==='localhost')window.__tiendasTest={emptyState,evolve,snapshot,validate,parseImport,csvCell,isPublicKey,save,refresh,refreshAuth,commit,init};
})();
