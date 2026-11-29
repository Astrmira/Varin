export const UI_WORK_CSS = `
:where(.varin-controls){color:inherit;font:inherit}
.varin-controls :where(input,select,textarea,button){font:inherit;color:inherit;border:1px solid var(--border);border-radius:.45rem;padding:.5rem .7rem;max-width:100%;min-width:0;background:transparent}
.varin-controls :where(input,textarea,select){background:var(--background);color:var(--foreground)}
.varin-controls :where(input[type=checkbox],input[type=radio]),:where(.varin-range,.varin-progress){accent-color:var(--primary)}
.varin-controls :where(button){cursor:pointer;transition:background-color .15s ease}
.varin-controls button:hover{background:var(--muted);color:var(--muted-foreground)}
.varin-controls :where(:focus-visible){outline:2px solid var(--primary);outline-offset:2px}
.varin-controls :disabled{opacity:.5;cursor:default}
:where(.varin-field){display:flex;flex-direction:column;gap:.4rem;margin:.7rem 0}
:where(.varin-row,.varin-segments){display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
:where(.varin-grid){display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr));gap:.65rem}
:where(.varin-stack){display:grid;gap:.65rem}
:where(.varin-card){padding:.9rem;border:1px solid var(--border);border-radius:.7rem;background:var(--card);color:var(--card-foreground)}
:where(.varin-metric){font-size:1.4em;font-weight:600;font-variant-numeric:tabular-nums}
:where(.varin-badge){display:inline-block;border-radius:100px;padding:.15em .6em;background:var(--muted);color:var(--muted-foreground);font-size:.85em}
:where(.varin-progress){width:100%;display:block}
:where(.varin-segments){padding:.2rem;border-radius:.55rem;background:var(--muted);gap:.2rem}
.varin-segments :where(button){color:inherit;border:1px solid transparent;background:transparent;padding:.35rem .6rem;border-radius:.4rem}
.varin-segments :where([aria-pressed=true],[aria-selected=true]){background:var(--card);color:var(--card-foreground);border-color:var(--border)}
:where(.varin-range){display:flex;align-items:center;gap:.6rem}
.varin-range :where(input[type=range]){flex:1;min-width:0}
.varin-range :where(output){font-variant-numeric:tabular-nums}
.varin-note{font-size:.875em;opacity:.75}.varin-error{color:var(--destructive,#b42318)}
`;

/** The frame and the standalone export both include the opt-in styles. */
export const UI_CONTROLS_MODULE = `
export function install(root=document.getElementById('work') || document.body){
  root.classList.add('varin-controls');return root;
}
export function button(label, onClick){const node=document.createElement('button');node.type='button';node.textContent=label;if(onClick)node.addEventListener('click',onClick);return node}
export function field(label, input){const node=document.createElement('label');node.className='varin-field';const text=document.createElement('span');text.textContent=label;node.append(text,input);return node}
export function status(container, text, error=false){let node=container.querySelector('[data-varin-status]');if(!node){node=document.createElement('p');node.dataset.varinStatus='';container.append(node)}node.setAttribute('role',error?'alert':'status');node.className=error?'varin-error':'varin-note';node.textContent=text;return node}
export const controls=Object.freeze({install,button,field,status});
`;
