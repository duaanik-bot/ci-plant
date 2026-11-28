import { lazy } from 'react';
import { gaTrackLoad } from './codeWatch.js';

export const gaLazy = loader => lazy(gaTrackLoad(loader));
