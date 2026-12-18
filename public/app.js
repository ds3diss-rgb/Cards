'use strict';

const SAVE_KEY = 'samogen-cards:run:v041';
const SAVE_VERSION = 1;
const schools = Object.freeze({fire:'Пиромантия',ice:'Криомантия',shock:'Молния',summon:'Некромантия',blood:'Магия крови',poison:'Ассасин',guard:'Воин'});
const effects = Object.freeze({fire:'Горение',ice:'Ослабление атаки',shock:'Заряд',summon:'Урон слуги за ход',blood:'Потеря своего HP',poison:'Яд',guard:'Контратака'});
const base = [
  {n:'Ржавый нож',c:1,d:6,b:0},
  {n:'Укрытие',c:1,d:0,b:5},
  {n:'Грязный удар',c:2,d:12,b:0},
  {n:'Передышка',c:1,d:0,b:8},
];
const pool = [
  ['Угольный шрам',1,4,0,'fire',3],['Ледяная печать',1,4,0,'ice',3],
  ['Грозовая игла',1,5,0,'shock',2],['Костяной слуга',2,0,0,'summon',3],
  ['Кровавый обет',1,12,0,'blood',3],['Змеиный зуб',1,3,0,'poison',4],
  ['Стальной ответ',1,0,6,'guard',3],['Погребальный жар',2,6,0,'fire',6],
  ['Морозный панцирь',1,0,5,'ice',2],['Гнилой клинок',2,7,0,'poison',6],
].map(([n,c,d,b,k,v]) => ({n,c,d,b,k,v}));
const enemies = [['Голодный мертвец',25,6],['Лесной палач',34,8],['Хранитель склепа',48,10]];
let state;
let aiBusy = false;
let aiSerial = 0;
let aiController = null;
let artSerial = 0;
let storageOK = true;

function uuid() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(x => x.toString(16).padStart(2,'0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}
function shuffle(items) {
  const result = [...items];
  for (let i=result.length-1;i>0;i--) {
    const j = Math.floor(Math.random()*(i+1));
    [result[i],result[j]] = [result[j],result[i]];
  }
  return result;
}
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function integer(value,min,max) {
  return Number.isInteger(value) && value>=min && value<=max;
}
function hasSchool(value) {
  return Object.prototype.hasOwnProperty.call(schools,value);
}
function validCard(card, generated=false) {
  if (!card || typeof card!=='object' || typeof card.n!=='string' || card.n.length<3 || card.n.length>120) return false;
  if (!integer(card.c,1,3) || !integer(card.d,0,18) || !integer(card.b,0,15)) return false;
  if (card.k!==undefined && (!hasSchool(card.k) || !integer(card.v,1,6))) return false;
  if (card.k2!==undefined && (!hasSchool(card.k2) || card.k2===card.k || !integer(card.v2,1,4))) return false;
  if (generated) {
    if (card.source!=='workers-ai' || !hasSchool(card.k) || card.n.length>48) return false;
    const weights = {fire:2,ice:1.5,shock:2,summon:5,blood:-1,poison:3,guard:1.5};
    const budget = card.d+card.b+weights[card.k]*card.v+(card.k2?weights[card.k2]*card.v2:0);
    if (budget<3 || budget>card.c*7+2) return false;
  }
  return true;
}
function canonicalCard(card) {
  const result = {n:card.n,c:card.c,d:card.d,b:card.b};
  if (card.k) Object.assign(result,{k:card.k,v:card.v});
  if (card.k2) Object.assign(result,{k2:card.k2,v2:card.v2});
  if (card.source==='workers-ai') result.source='workers-ai';
  if (typeof card.model==='string') result.model=card.model.slice(0,120);
  return result;
}
function readSave() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    const s = saved.state;
    const idOK = value => typeof value==='string' && /^[a-f0-9-]{36}$/i.test(value);
    if (saved.version!==SAVE_VERSION || !s || !idOK(s.runId) || !['fight','reward','dead'].includes(s.mode)) return null;
    if (!integer(s.hp,0,50) || !integer(s.energy,0,3) || !integer(s.block,0,100000) || !integer(s.stage,0,10000)) return null;
    if (!['deck','pile','discard','hand','rewards'].every(key => Array.isArray(s[key]) && s[key].length<=10010 && s[key].every(c => validCard(c)))) return null;
    if (s.deck.length<10 || s.hand.length>5 || s.rewards.length>3) return null;
    if (!s.enemy || typeof s.enemy.n!=='string' || s.enemy.n.length>80 || !integer(s.enemy.max,1,100000) || !integer(s.enemy.hp,0,s.enemy.max) || !integer(s.enemy.a,0,100000)) return null;
    if (!s.status || !['fire','ice','shock','poison'].every(key => integer(s.status[key],0,100000))) return null;
    if (!integer(s.minion,0,100000) || !integer(s.retaliate,0,100000)) return null;
    if (s.mode==='reward' && (!idOK(s.rewardRequestId) || s.rewards.length!==3)) return null;
    if (typeof s.msg!=='string' || typeof s.aiMessage!=='string' || !['idle','loading','success','error','paused'].includes(s.aiState)) return null;
    if (s.aiState==='success' && !s.rewards.some(c=>c.source==='workers-ai')) return null;
    return s;
  } catch (_) {
    storageOK = false;
    return null;
  }
}
function save() {
  try {
    localStorage.setItem(SAVE_KEY,JSON.stringify({version:SAVE_VERSION,state}));
    storageOK = true;
  } catch (_) { storageOK = false; }
  document.getElementById('save-status').textContent = storageOK
    ? 'Забег и карты сохранены на этом устройстве.'
    : 'Браузер не разрешил сохранение. Не закрывай вкладку, чтобы сохранить забег.';
}
function cancelGeneration() {
  aiSerial++;
  if (aiController) aiController.abort();
  aiController = null;
  aiBusy = false;
}
function newRun() {
  cancelGeneration();
  state = {
    runId:uuid(),deck:[...Array(5).fill(base[0]),...Array(3).fill(base[1]),base[2],base[3]].map(c=>({...c})),
    hp:50,energy:3,block:0,stage:0,hand:[],pile:[],discard:[],rewards:[],enemy:null,
    mode:'fight',msg:'Ты просыпаешься у заброшенной дороги. Сыграй карту, затем заверши ход.',
    status:{fire:0,ice:0,shock:0,poison:0},minion:0,retaliate:0,
    rewardRequestId:null,aiState:'idle',aiMessage:'',
  };
  startFight();
}
function startFight() {
  const e = enemies[state.stage%enemies.length];
  const cycle = Math.floor(state.stage/enemies.length);
  state.enemy = {n:e[0],hp:e[1]+cycle*8,max:e[1]+cycle*8,a:e[2]+cycle*2};
  state.status = {fire:0,ice:0,shock:0,poison:0};
  state.minion=0; state.retaliate=0; state.pile=shuffle(state.deck);
  state.discard=[]; state.hand=[]; state.rewards=[]; state.mode='fight';
  state.rewardRequestId=null; state.aiState='idle'; state.aiMessage='';
  turn();
}
function turn() {
  state.energy=3; state.block=0; state.retaliate=0;
  while (state.hand.length<5) {
    if (!state.pile.length) {state.pile=shuffle(state.discard);state.discard=[];}
    if (!state.pile.length) break;
    state.hand.push(state.pile.pop());
  }
  render();
}
function win() {
  if (state.mode!=='fight') return;
  state.enemy.hp=0;state.mode='reward';
  state.msg='Победа. Выбери одну карту в колоду.';
  state.rewards=shuffle(pool).slice(0,3).map(c=>({...c}));
  const kinds = Object.keys(schools).filter(k=>state.deck.some(c=>c.k===k||c.k2===k));
  if (kinds.length>=2) {
    const selected = shuffle(kinds).slice(0,2);
    state.rewards[2]={n:'Сплетение: '+schools[selected[0]]+' / '+schools[selected[1]],c:2,d:4,b:0,k:selected[0],v:2,k2:selected[1],v2:2};
  }
  state.rewardRequestId=uuid();state.aiState='idle';state.aiMessage='';
  render();
  void generateReward();
}
function bloodCost(card) {
  return (card.k==='blood'?card.v:0)+(card.k2==='blood'?card.v2:0);
}
function canPlay(card) {
  return card.c<=state.energy && state.hp>bloodCost(card);
}
function effect(kind,value) {
  if (!kind) return;
  if (kind==='summon') state.minion+=value;
  else if (kind==='blood') state.hp-=value;
  else if (kind==='guard') state.retaliate+=value;
  else {
    state.status[kind]+=value;
    if (kind==='shock') {
      const strikes=Math.floor(state.status.shock/4);
      state.enemy.hp-=8*strikes;
      state.status.shock%=4;
    }
  }
}
function play(index) {
  if (state.mode!=='fight') return;
  const card=state.hand[index];
  if (!card || !canPlay(card)) return;
  state.energy-=card.c;state.enemy.hp-=card.d;state.block+=card.b;
  effect(card.k,card.v);effect(card.k2,card.v2);
  state.discard.push(...state.hand.splice(index,1));
  state.msg=card.n+': '+desc(card);
  if (state.enemy.hp<=0) return win();
  render();
}
function choose(index) {
  if (state.mode!=='reward' || !state.rewards[index]) return;
  state.deck.push({...state.rewards[index]});
  advance();
}
function advance() {
  if (state.mode!=='reward') return;
  cancelGeneration();
  if (state.stage>=10000) {
    state.msg='Ты прошёл все главы этой версии. Можно начать новый забег.';
    state.mode='dead';render();return;
  }
  state.stage++;state.hp=Math.min(50,state.hp+5);
  state.msg='Следующая битва. Восстановлено до 5 здоровья.';
  startFight();
}
function endTurn() {
  if (state.mode!=='fight') return;
  state.enemy.hp-=state.status.fire+state.status.poison+state.minion;
  state.status.fire=Math.max(0,state.status.fire-2);
  state.status.poison=Math.max(0,state.status.poison-1);
  if (state.enemy.hp<=0) return win();
  const attack=Math.max(0,state.enemy.a-state.status.ice);
  state.status.ice=0;
  const damage=Math.max(0,attack-state.block);
  state.hp=Math.max(0,state.hp-damage);
  state.msg='Противник наносит '+damage+' урона.';
  if (!state.hp) {
    state.mode='dead';state.msg='Твой путь оборвался. В этом забеге пройдено битв: '+state.stage+'.';render();return;
  }
  if (attack>0) state.enemy.hp-=state.retaliate;
  if (state.enemy.hp<=0) return win();
  state.discard.push(...state.hand);state.hand=[];
  state.enemy.a=Math.max(3,state.enemy.a+(Math.random()<.5?-2:2));
  turn();
}
function desc(card) {
  return [card.d?'Урон '+card.d:'',card.b?'Броня '+card.b:'',card.k?effects[card.k]+' '+card.v:'',card.k2?effects[card.k2]+' '+card.v2:''].filter(Boolean).join(' · ');
}

// Illustration geometry is generated locally. Card names are never injected into markup.
function art(name,enemy=false){let seed=[...name].reduce((a,c)=>(a*31+c.charCodeAt(0))>>>0,7);let hue=seed%360;let id='g'+(++artSerial)+'-'+seed+(enemy?'e':'c');let shield=/Укрытие|Передышка|Покров|Щит|Обет/.test(name);let boss=/Хранитель/.test(name);let forest=/Лесной/.test(name);let motif=enemy?`<path d="M22 100 Q25 60 43 52 L36 32 48 13 61 25 75 13 87 32 80 52 Q100 65 105 100Z" fill="#16151b" stroke="hsl(${hue},35%,48%)" stroke-width="2"/><path d="M43 40 L60 28 79 40 74 63 61 73 47 62Z" fill="${boss?'#b8a17c':forest?'#667566':'#a2a08c'}"/><path d="M47 45 L58 49 49 53 M75 45 L64 49 73 53" fill="#ffb765"/><path d="M54 62 L68 62 M57 57 L61 53 65 57" stroke="#29212a" stroke-width="3"/><path d="M25 92 L43 64 54 100 M96 92 L80 64 68 100" fill="none" stroke="#706054" stroke-width="5"/>`:shield?`<path d="M60 12 L93 27 88 64 Q79 84 60 95 Q41 84 32 64 L27 27Z" fill="#393f49" stroke="#c6a674" stroke-width="4"/><path d="M60 22 V82 M39 44 H81" stroke="#c6a674" stroke-width="5"/><path d="M60 22 L82 33 78 61 60 82Z" fill="#ffffff18"/>`:`<g transform="rotate(32 60 52)"><path d="M60 7 L71 25 65 69 55 69 49 25Z" fill="#b7b7bd" stroke="#e4cda0"/><path d="M60 12 V65" stroke="#fff"/><path d="M42 70 H78 L74 77 H46Z" fill="#b38a4c"/><path d="M56 77 H64 V96 H56Z" fill="#604136"/></g>`;let sparks=Array.from({length:18},(_,i)=>{let x=(seed+i*47)%120,y=(seed+i*31)%100;return `<circle cx="${x}" cy="${y}" r="${i%3*.45+.4}" fill="#eac58c" opacity=".55"/>`}).join('');return `<svg viewBox="0 0 120 100" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg"><defs><radialGradient id="${id}"><stop stop-color="hsl(${hue},35%,42%)"/><stop offset="1" stop-color="#10121b"/></radialGradient></defs><rect width="120" height="100" fill="url(#${id})"/><path d="M0 85 L20 38 31 79 45 45 65 85 85 38 120 80 V100 H0Z" fill="#11151c" opacity=".55"/><circle cx="60" cy="48" r="37" fill="none" stroke="#d5b77b" opacity=".35"/><circle cx="60" cy="48" r="42" fill="none" stroke="#d5b77b" stroke-dasharray="2 5" opacity=".4"/>${sparks}${motif}</svg>`}

function render() {
  artSerial=0;
  const enemyBox=document.getElementById('enemy');
  enemyBox.replaceChildren();
  enemyBox.append(el('small',`Глава ${state.stage+1} · ${state.stage%3===2?'Босс':'Сражение'}`));
  const picture=el('div');picture.id='sigil';picture.innerHTML=art(state.enemy.n,true);enemyBox.append(picture);
  enemyBox.append(el('h2',state.enemy.n));
  const hpBar=el('progress');hpBar.max=state.enemy.max;hpBar.value=Math.max(0,state.enemy.hp);hpBar.setAttribute('aria-label','Здоровье противника');enemyBox.append(hpBar);
  enemyBox.append(el('p',`${Math.max(0,state.enemy.hp)}/${state.enemy.max} HP · Намерение: ⚔ ${Math.max(0,state.enemy.a-state.status.ice)}`));
  const activeEffects=Object.keys(state.status).filter(k=>state.status[k]).map(k=>effects[k]+' '+state.status[k]).join(' · ');
  enemyBox.append(el('p',activeEffects||'Нет эффектов','enemy-effects'));
  const stats=document.getElementById('stats');stats.replaceChildren();
  [`♥ ${state.hp}/50`,`◆ ${state.energy}/3`,`⛨ ${state.block}`,`Слуги: ${state.minion}`,`Ответ: ${state.retaliate}`].forEach(t=>stats.append(el('span',t)));
  document.getElementById('log').textContent=state.msg;
  const kinds=Object.keys(schools).filter(k=>state.deck.some(c=>c.k===k||c.k2===k));
  document.getElementById('deckinfo').textContent=`Путь: ${kinds.map(k=>schools[k]).join(' / ')||'Бродяга'} · Колода: ${state.deck.length} · Добор: ${state.pile.length} · Сброс: ${state.discard.length}`;
  document.getElementById('hand-title').textContent=state.mode==='reward'?'Выбери награду':state.mode==='dead'?'Конец забега':'Твои карты';
  document.getElementById('generation').hidden=state.mode!=='reward';
  document.getElementById('ai-status').textContent=state.aiMessage;
  document.getElementById('retry-ai').hidden=state.mode!=='reward'||aiBusy||state.aiState!=='error';
  const hand=document.getElementById('hand');hand.replaceChildren();
  if (state.mode==='dead') hand.append(el('div',`Битв пройдено: ${state.stage}. Начни новый забег кнопкой ниже.`,'death'));
  else {
    const displayed=state.mode==='reward'?state.rewards:state.hand;
    displayed.forEach((card,index)=>{
      const button=el('button',undefined,'card'+(card.source==='workers-ai'?' ai-card':''));button.type='button';
      button.disabled=state.mode==='fight'&&!canPlay(card);
      button.setAttribute('aria-label',`${card.n}. ${card.c} энергии. ${desc(card)}${card.source==='workers-ai'?'. Создана нейросетью':''}`);
      const cost=el('span',card.c,'cost');button.append(cost);
      const cardArt=el('div');cardArt.innerHTML=art(card.n);button.append(cardArt.firstElementChild);
      button.append(el('b',card.n));
      button.append(el('span',[card.k,card.k2].filter(Boolean).map(k=>schools[k]).join(' / ')||'Бродяга','school'));
      button.append(el('span',desc(card),'description'));
      if (card.source==='workers-ai') button.append(el('span','ИИ','ai-badge'));
      if (state.mode==='fight'&&state.hp<=bloodCost(card)) button.title='Недостаточно здоровья для оплаты магии крови';
      const reward=state.mode==='reward';
      button.addEventListener('click',()=>reward?choose(index):play(index));
      hand.append(button);
    });
  }
  const end=document.getElementById('end');end.hidden=state.mode==='dead';
  end.textContent=state.mode==='reward'?'Пропустить награду':'Завершить ход';
  save();
}
function generationMessage(code) {
  const messages = {
    TIMEOUT:'Нейросеть не успела ответить. Можно повторить запрос или выбрать обычную карту.',
    AI_UNAVAILABLE:'Нейросеть сейчас недоступна. Можно повторить запрос или выбрать обычную карту.',
    INVALID_CARD:'Ответ нейросети не прошёл проверку карты. Можно повторить генерацию.',
    RATE_LIMIT:'Лимит частоты запросов достигнут. Подожди минуту перед повтором или выбери обычную карту.',
    AI_LIMIT:'Достигнут лимит Workers AI. Попробуй позже; обычные награды доступны.',
    NOT_CONFIGURED:'Workers AI ещё не подключён на сервере. Сейчас доступны обычные награды.',
    BAD_REQUEST:'Сервер не принял запрос генерации. Сейчас можно выбрать обычную награду.',
  };
  return messages[code]||'Не удалось получить карту от нейросети. Проверь интернет или выбери обычную награду.';
}
async function generateReward() {
  if (state.mode!=='reward'||aiBusy||state.aiState==='success') return;
  const serial=++aiSerial;
  const runId=state.runId;
  const requestId=state.rewardRequestId;
  const controller=new AbortController();aiController=controller;
  const timer=setTimeout(()=>controller.abort(),35000);
  aiBusy=true;state.aiState='loading';
  state.aiMessage='Нейросеть создаёт третью награду под твою колоду… Обычные карты уже можно выбрать.';
  render();
  const stillCurrent=()=>serial===aiSerial&&state.mode==='reward'&&state.runId===runId&&state.rewardRequestId===requestId;
  try {
    const body={runId,requestId,stage:state.stage,deck:state.deck.slice(-250).map(card=>({n:card.n.slice(0,48),...(card.k?{k:card.k}:{}),...(card.k2?{k2:card.k2}:{})}))};
    const response=await fetch('/api/card',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:controller.signal,credentials:'same-origin'});
    const data=await response.json();
    if (!stillCurrent()) return;
    if (!response.ok) {
      const error=new Error('generation');error.code=data?.error?.code;throw error;
    }
    if (!validCard(data,true)) {const error=new Error('card');error.code='INVALID_CARD';throw error;}
    state.rewards[2]=canonicalCard(data);state.aiState='success';
    state.aiMessage='Готово: третья награда создана нейросетью и отмечена «ИИ».';
  } catch (error) {
    if (!stillCurrent()) return;
    state.aiState='error';state.aiMessage=generationMessage(error.name==='AbortError'?'TIMEOUT':error.code);
  } finally {
    clearTimeout(timer);
    if (stillCurrent()) {aiBusy=false;aiController=null;render();}
  }
}
async function checkConnection() {
  const output=document.getElementById('connection');
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),10000);
  try {
    const response=await fetch('/api/health',{cache:'no-store',signal:controller.signal});
    if (!response.ok) throw new Error('health');
    const data=await response.json();
    output.textContent=data?.ai?.configured
      ? 'Подключение Workers AI настроено. Проверим генерацию после первой победы.'
      : 'Workers AI ещё не настроен. Доступны обычные награды.';
  } catch (_) {output.textContent='Нет связи с сервером генерации. Боёвка доступна.';}
  finally {clearTimeout(timer);}
}
document.getElementById('end').addEventListener('click',()=>state.mode==='reward'?advance():endTurn());
document.getElementById('retry-ai').addEventListener('click',()=>{void generateReward();});
document.getElementById('new-run').addEventListener('click',()=>{
  if (state.mode==='dead'||window.confirm('Начать новый забег? Текущая колода и прогресс будут сброшены.')) newRun();
});
window.addEventListener('pagehide',()=>{
  if (aiBusy) {
    cancelGeneration();state.aiState='paused';state.aiMessage='Запрос будет продолжен при возвращении в игру.';save();
  }
});
window.addEventListener('pageshow',()=>{
  if (state.mode==='reward'&&['paused','loading','idle'].includes(state.aiState)&&!aiBusy) void generateReward();
});
state=readSave();
if (state) {
  render();
  if (state.mode==='reward'&&['loading','paused','idle'].includes(state.aiState)) void generateReward();
} else newRun();
void checkConnection();
