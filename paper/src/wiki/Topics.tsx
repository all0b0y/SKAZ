import { AnimalLoader } from '../shared/AnimalLoader';
import { useEffect, useState } from 'react';
import { ChoiceDialog, SearchChoices } from './ChoiceDialog';
import type { EditProps } from './ChoiceDialog';
import { Dialog, get, go, Icon, invalidate, report, send, useData } from '../core';
import { useDelayed, usePages } from '../materials/catalog';
import type { Material, Page } from '../materials/catalog';
import type { KbArea, KbAreaMap, KbAreaMaterials, KbEndpoints } from '../types';
import { topicTiles } from './topicTiles';
import './topics.css';

const path = (id:string) => '/kb/explore/areas/' + encodeURIComponent(id);
const open = (topic?:string) => go('wiki',{topics:1,topic});
const prefix = 'wiki:topics:';

function useMap(parent?:string) {
  return useData(prefix + 'map:' + (parent ?? ''), () => get<KbAreaMap>('/kb/explore/map',{parent_id:parent}));
}

type Overlay = {close:()=>void};
function Edit(props:EditProps) {
  return <ChoiceDialog {...props} fallback="Could not save this topic." done={target=>{
    invalidate(prefix);
    invalidate('explore:map');
    open(target);
  }}/>;
}

export function NewTopic({parent,area}:{parent?:string; area?:KbArea}) {
  const [editing, edit] = useState(false);
  const [value, set] = useState('');
  const name = value.trim();
  const title = area ? 'Rename topic' : parent ? 'New subtopic' : 'New topic';
  async function save() {
    if (area) {
      const change: KbEndpoints['PATCH /kb/explore/areas/{area_id}']['body'] = {name};
      return (await send<KbArea>('PATCH',path(area.id),change)).id;
    }
    const body: KbEndpoints['POST /kb/explore/areas']['body'] = {name,parent_id:parent};
    return (await send<KbArea>('POST','/kb/explore/areas',body)).id;
  }
  return <>
    <button type="button" className={parent || area ? 'btn ghost sm' : 'btn line sm'}
      onClick={() => {set(area?.name ?? ''); edit(true);}}>
      {!area && <Icon name="plus"/>}{title}
    </button>
    {editing && <Edit title={title} close={()=>edit(false)} enabled={!!name && name !== area?.name} submit="Save" save={save}>
      <label className="r51n__l">Name<input value={value} maxLength={200} autoFocus onFocus={event=>event.target.select()}
        onChange={e=>set(e.target.value)}/></label>
    </Edit>}
  </>;
}

function Merge({area,close}:Overlay & {area:KbArea}) {
  const [target, choose] = useState('');
  const {data,error} = useMap(area.parent_id ?? undefined);
  const choices = data?.areas.filter(item=>item.id !== area.id);
  return <Edit title="Merge topic" submit="Merge" enabled={!!choices?.some(item=>item.id === target)} close={close}
    save={async()=>{
      const body: KbEndpoints['POST /kb/explore/areas/{area_id}/merge']['body'] = {into_id:target};
      return (await send<KbArea>('POST',path(area.id) + '/merge',body)).id;
    }}>
    <p>Move the materials and subtopics of «{area.name}» into another topic.</p>
    <div className="wk-topic-choices">
      {error && <p role="alert">{error.message}</p>}
      {!data && !error && <AnimalLoader size="panel" label="Loading topics…"/>}
      {choices?.map(item=><label key={item.id}>
        <input type="radio" name="target" checked={target === item.id} onChange={()=>choose(item.id)}/>{item.name}
      </label>)}
      {choices?.length === 0 && <p className="t-meta">Create another topic first.</p>}
    </div>
  </Edit>;
}

function AddMaterial({area,close}:Overlay & {area:KbArea}) {
  const [text, set] = useState('');
  const [id, choose] = useState('');
  const q = useDelayed(text.trim());
  const {items,loading,failed,footer} = usePages<Material>(prefix + 'pick:' + q,after=>
    get<Page<Material>>('/kb/paper/materials',{q,after_key:after?.key,after_id:after?.id,limit:40}), 'Loading materials…');
  return <Edit title="Add material" submit="Move" enabled={!!id && q === text.trim()} close={close} save={async()=>{
    const body: KbEndpoints['PUT /kb/materials/{material_id}/topic']['body'] = {area_id:area.id};
    await send('PUT','/kb/materials/' + encodeURIComponent(id) + '/topic',body);
    return area.id;
  }}>
    <SearchChoices name="material" label={'Move a material to «'+area.name+'»'} placeholder="Search materials"
      empty="No materials found." text={text} set={set} id={id} choose={choose} items={items}
      loading={loading} failed={failed} footer={footer}/>
  </Edit>;
}

function Actions({area}:{area:KbArea}) {
  const [dialog, show] = useState<'merge'|'delete'|'add'>();
  const close = () => show(undefined);
  return <div className="wk-topic-actions">
    <button type="button" className="btn line sm" onClick={()=>show('add')}>Add material</button>
    {!area.parent_id && <NewTopic parent={area.id}/>}
    <NewTopic area={area}/>
    <button type="button" className="btn ghost sm" onClick={()=>show('merge')}>Merge topic</button>
    <button type="button" className="btn ghost sm" onClick={()=>show('delete')}>Delete topic</button>
    {dialog === 'merge' && <Merge area={area} close={close}/>}
    {dialog === 'add' && <AddMaterial area={area} close={close}/>}
    {dialog === 'delete' && <Edit title="Delete topic" submit="Delete" enabled close={close} save={async()=>{
      await send('DELETE',path(area.id));
      return area.parent_id ?? undefined;
    }}>
      <p>Delete «{area.name}» and its subtopics? Their materials will stay in your library without a topic.</p>
    </Edit>}
  </div>;
}

function rows(items:Array<KbArea>) {
  return items.map(item=><button key={item.id} type="button"
    className="sd-row" onClick={()=>open(item.id)}><span className="t">{item.name}</span></button>);
}

function MapTiles({areas}:{areas:Array<KbArea>}) {
  const [others, show] = useState(false);
  const tiles = topicTiles(areas);
  const more = tiles.find(tile=>tile.items.length > 1);
  return <>
    {!!tiles.length && <div className="m54-map">
      {tiles.map(({items,count,width,height})=>{
        const first = items[0];
        if (!first) {return null;}
        const group = items.length > 1;
        const title = group ? 'Other' : first.name;
        return <button type="button" key={first.id} title={title}
          style={{gridColumn:'span ' + width,gridRow:'span ' + height}}
          onClick={()=>group ? show(true) : open(first.id)}>
          <span>{title}</span><small>{count}</small>
        </button>;
      })}
    </div>}
    {rows(areas.filter(area=>!area.concepts))}
    {others && more && <Dialog title="Other" onClose={()=>show(false)}>
      <div className="wk-topic-choices">{rows(more.items)}</div>
    </Dialog>}
  </>;
}

function TopicMaterials({id}:{id:string}) {
  const page = usePages(prefix + 'materials:' + id,async (after?:{id:string; cursor?:string})=>{
    const data = await get<KbAreaMaterials>(path(id) + '/materials',{cursor:after?.cursor,limit:40});
    return {more:!!data.next_cursor,items:data.materials.map(item=>({
      id:item.material_id,title:item.title,cursor:data.next_cursor ?? undefined,
    }))};
  }, 'Loading materials…');
  return <>
    {!!page.items.length && <h3>Materials</h3>}
    {page.items.map(item=><button type="button" className="sd-row" key={item.id}
      onClick={()=>go('materials',{m:item.id})}><span className="t">{item.title}</span></button>)}
    {page.footer}
  </>;
}

export function Topics({id}:{id?:string}) {
  const {data,error,reload} = useMap(id);
  const current = data?.breadcrumbs.at(-1);
  useEffect(()=>{
    if (id) {void send('POST',path(id) + '/opened').catch(report);}
  },[id]);
  return <section className="wk-topics" aria-label="Topics">
    {!data && !error && <AnimalLoader size="panel" label="Loading topics…"/>}
    {error && <p role="alert">{error.message} <button type="button" className="lnk" onClick={reload}>Retry</button></p>}
    {current && <>
      {data?.breadcrumbs.slice(0,-1).map(item=><button key={item.id} type="button" className="lnk"
        onClick={()=>open(item.id)}>{item.name}</button>)}
      <h2>{current.name}</h2>
      <Actions area={current}/>
    </>}
    {data && <MapTiles areas={data.areas}/>}
    {data && !id && !data.areas.length && <p className="t-meta">No topics yet.</p>}
    {id && current && <TopicMaterials id={id}/>}
  </section>;
}
