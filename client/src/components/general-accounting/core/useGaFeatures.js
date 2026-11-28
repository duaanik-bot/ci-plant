// useGaFeatures(book): a book's feature switches (Tally's F11; Setup › Features), for any screen that serves a feature a book may switch
// off — GST, TDS, TCS, bill-wise details, dimensions, budgets, cheques, fixed assets, the document inbox, ERP postings, multi-currency.
//
//   const { features, on, known } = useGaFeatures(book);
//   if (!on('bill_wise')) …            // the screen steps aside for a book that does not use it
//
//   features  every feature, true or false (lib/general-accounting/core.js GA_FEATURES); until the book's answer comes, the defaults
//             (every built feature on), so nothing is hidden while it loads and a screen never flickers off and on
//   on(key)   features[key] as a plain boolean
//   known     whether the book's own answer has come
//   reload()  ask again (the Features screen calls it after a save)
//
// GET /general-accounting/books/:id/features, held per book for the page's life, and asked again when another login changes a book's
// switches (useRealtimeRefresh on ga_books). A switch only decides what a screen offers: nothing recorded is deleted or hidden from the
// books, the reports or an export. No JSX: this is a .js file.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../../api.js';
import useRealtimeRefresh from '../../../lib/useRealtimeRefresh.js';
import { gaFeaturesOf } from '../../../lib/general-accounting/core.js';

const held = new Map();      // book id -> the features map the server last gave
const DEFAULTS = gaFeaturesOf({});

export function useGaFeatures(book) {
  const id = book?.id ?? null;
  const [answer, setAnswer] = useState(() => ({ id, features: held.get(id) ?? null }));
  const load = useCallback(async () => {
    if (id == null) return;
    try {
      const got = await api.get(`/general-accounting/books/${id}/features`);
      held.set(id, got.features);
      setAnswer({ id, features: got.features });
    } catch { /* the defaults stand: a screen is never hidden because a read failed */ }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  useRealtimeRefresh(load, ['ga_books'], { enabled: id != null });
  const features = answer.id === id && answer.features ? answer.features : (held.get(id) ?? DEFAULTS);
  const on = useCallback(key => features[key] === true, [features]);
  return { features, on, known: answer.id === id && answer.features != null, reload: load };
}

export default useGaFeatures;
