// TransferForm: move a fixed asset to another location or department from a day on (S10), in a modal. Props: { asset, dimensions,
// onClose, onDone(answer) }. The move is dated: each department keeps the depreciation of the days the asset sat with it, and a move is
// never dated into days a run has already charged (the server says so). Keys: Enter walks, Ctrl+A accepts, Esc closes.
import { useRef, useState } from 'react';
import { api } from '../../../api.js';
import { Button, Field, Input, useToast } from '../../ui.jsx';
import Modal from '../shell/GaDialog.jsx';
import DimsPicker from '../planning/DimsPicker.jsx';
import { Kbd } from '../shell/GaMenu.jsx';
import { useGaHotkeys } from '../../../lib/general-accounting/hotkeys.js';
import { useGaPeriod } from '../../../lib/general-accounting/period.js';
import { gaWalkKey } from './AssetParts.jsx';

export default function TransferForm({ asset, dimensions, onClose, onDone }) {
  const toast = useToast();
  const { date } = useGaPeriod();
  const box = useRef(null);
  const [f, setF] = useState({ transfer_date: date, to_location: asset.location ?? '', to_dims: asset.dims ?? {}, reason: '' });
  const [problem, setProblem] = useState('');
  const set = (key, value) => setF(prev => ({ ...prev, [key]: value }));
  const save = async () => {
    setProblem('');
    try {
      const answer = await api.post(`/general-accounting/assets/${asset.id}/transfers`, { ...f, to_location: f.to_location || null });
      toast?.success(`${asset.code} moves on ${answer.transfer.transfer_date}`);
      for (const w of answer.warnings ?? []) toast?.info(w.message);
      onDone?.(answer);
    } catch (e) { setProblem(e?.message || 'The move could not be saved.'); }
  };
  useGaHotkeys([{ key: 'Ctrl+A', label: 'Accept', run: save, inInputs: true }], { scope: 'Transfer' });
  const field = { 'data-ga-field': '' };
  return (
    <Modal open onClose={onClose} title={`Move ${asset.code}`}
      footer={<><Button variant="secondary" onClick={onClose}><Kbd>Esc</Kbd> Quit</Button><Button onClick={save}><Kbd>Ctrl+A</Kbd> Accept</Button></>}>
      <div ref={box} onKeyDown={e => gaWalkKey(e, box.current)} className="space-y-3">
        <p className="text-sm text-slate-600">{asset.name} is at <b>{asset.location || 'no location'}</b> now.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Moves on" required><Input type="date" value={f.transfer_date} onChange={e => set('transfer_date', e.target.value)} autoFocus {...field} /></Field>
          <Field label="To location"><Input value={f.to_location} onChange={e => set('to_location', e.target.value)} {...field} /></Field>
        </div>
        <Field label="To department">
          <div className="flex flex-wrap gap-2">
            <DimsPicker dimensions={dimensions} dims={f.to_dims} compact={false} lineKey="transfer" label="transfer" onChange={next => set('to_dims', next)} />
          </div>
        </Field>
        <Field label="Why it moves" required><Input value={f.reason} onChange={e => set('reason', e.target.value)} {...field} /></Field>
        {problem && <p className="text-sm font-medium text-red-600">{problem}</p>}
      </div>
    </Modal>
  );
}
