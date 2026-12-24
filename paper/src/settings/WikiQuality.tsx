import { Dialog, get, useData } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import { Failure, Row } from './controls';
import { useDecisions } from './options';

type Quality = Record<'statements_checked'|'statements_unsupported'|'concepts_joined'|'concepts_not_explained'|
  'concepts'|'concepts_one_statement'|'concepts_edited'|'concepts_deleted', number>;
const n = (value: number) => value.toLocaleString('en');

/** Counts SKAZ keeps while it builds the wiki. They show a change, for example after another wiki model. */
export function WikiQuality({close}: {close: () => void}) {
  const quality = useData('wiki:quality', () => get<Quality>('/kb/wiki/paper/quality'));
  const decisions = useDecisions();
  const value = quality.data;
  const {decided = 0, undecided = 0} = decisions.data?.stats ?? {};
  return <Dialog title="Wiki quality" onClose={close}>
    <Failure {...quality}/>
    {!value ? quality.loading && <AnimalLoader size="panel" label="Counting…"/> : <div className="set-list">
      <Row label="Checked against the source" hint="Statements that say more than the passage they cite are left out">
        <span className="set-v">{value.statements_checked ? n(value.statements_checked) + ' · ' + n(value.statements_unsupported) + ' left out' : 'Nothing checked yet'}</span></Row>
      <Row label="Found, but given no page" hint="Details go to the page of a broader concept">
        <span className="set-v">{n(value.concepts_joined)} joined · {n(value.concepts_not_explained)} only named</span></Row>
      <Row label="Pages with one statement" hint="Many of them mean the wiki collects names">
        <span className="set-v">{n(value.concepts_one_statement)} of {n(value.concepts)}</span></Row>
      <Row label="Corrected by you"><span className="set-v">{n(value.concepts_edited)} edited · {n(value.concepts_deleted)} deleted</span></Row>
      <Row label="Decision model" hint="Questions it wasn’t sure about go to the wiki model">
        <span className="set-v">{decided + undecided ? n(decided) + ' of ' + n(decided + undecided) + ' answered' : 'Not asked yet'}</span></Row>
    </div>}
    <div className="dialog__foot"><button type="button" className="btn fill" onClick={close}>Close</button></div>
  </Dialog>;
}
