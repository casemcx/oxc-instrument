import type { Hono } from 'hono';
import { CoverageController } from './coverage';
import { HomeController } from './home';

export const setupRouter = (app: Hono) => {
  new CoverageController().router('/__traffic_coverage__', app);
  new HomeController().router('/home', app);
};
