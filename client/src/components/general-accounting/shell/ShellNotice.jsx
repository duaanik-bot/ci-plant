// ShellNotice: what the shell draws where a screen is not there (S9). Two cases, each one plain panel and nothing that could be read as
// the books:
//
//   <ShellNotice kind="coming" title="Fixed assets" book={book} />   a screen of the route contract (nav.js GA_ROUTES) another part of
//                                                                     this build has not landed yet in this copy: "Coming in this build"
//   <ShellNotice kind="missing" book={book} />                       a path under /general-accounting no screen claims
//
// Esc goes back (the shell's), and Alt+G opens any other screen; the panel says so and offers the Gateway.
import { Link } from 'react-router-dom';
import { Button, PageHeader } from '../../ui.jsx';
import { useGaCrumb } from './ModuleHeader.jsx';
import { Kbd } from './GaMenu.jsx';

export default function ShellNotice({ kind = 'coming', title, book, what }) {
  const heading = kind === 'missing' ? 'No such screen' : title;
  useGaCrumb(heading);
  return (
    <div>
      <PageHeader title={heading} subtitle={book ? `${book.name}` : undefined} />
      <div className="ci-form-panel max-w-2xl">
        <div className="ci-form-panel-title"><span>{kind === 'missing' ? 'Not in General Accounting' : 'Coming in this build'}</span></div>
        <p className="text-sm text-[#1D1D1F]">
          {kind === 'missing'
            ? 'No screen of General Accounting lives at this address.'
            : `${what || `The ${title} screen`} is being built in this round of General Accounting and has not landed in this copy yet.`}
        </p>
        <p className="mt-2 text-xs text-[#6E6E73]">
          <Kbd>Esc</Kbd> goes back · <Kbd>Alt + G</Kbd> opens any other screen · <Kbd>F1</Kbd> lists the keys
        </p>
        <div className="mt-3"><Link to="/general-accounting"><Button variant="secondary" size="sm">Gateway</Button></Link></div>
      </div>
    </div>
  );
}
