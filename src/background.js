import '../public/background.js';
import { installBackground } from './background-runner.js';
import { createClient, createAdapter } from './telegram.js';
import { runDueRules } from './automation.js';
installBackground({createClient,createAdapter,runDueRules});
