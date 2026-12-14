import "dotenv/config";
import "express-async-errors";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import {createCrmRegistrationRouter} from "./crm-registration/router";
import { createOdimAdministrationActionsRouter } from "./controllers/odim-administration-actions.controller";
import { handleRequestError } from "@rgranatodutra/http-errors";
import InstancesController from "./controllers/instances.controller";
import ServersController from "./controllers/servers.controller";
import ParametersController from "./controllers/parameters.controller";
import PoolsController from "./controllers/pools.controller";
import AuthController from "./controllers/auth.controller";
import GeoController from "./controllers/geo.controller";
import { Logger, logRoutes } from "@in.pulse-crm/utils";
import { startZeroTierRecovery } from "./services/zerotier-recovery.service";
import { CATALOG_BOUNDARY_MARKER, requireInternalTransport, transportProbe } from "./utils/internal-transport";
import { createAdminRouter } from "./admin/router";
import { adminParserError } from "./admin/parser-error";
import { createOperationalLogRetentionRouter } from "./controllers/operational-log-retention.controller";
import { createCatalogOrderingRouter } from "./controllers/catalog-ordering.controller";
import { createOdimSatisfactionQuestionRouter } from "./controllers/odim-satisfaction-question.controller";
import { createOdimProposalActionsRouter } from "./controllers/odim-proposal-actions.controller";
import { createOdimScheduleActionsRouter } from "./controllers/odim-schedule-actions.controller";

const app = express();
const appPort = Number(process.env["LISTEN_PORT"]) || 8000;

const controllers = {
	instances: new InstancesController(),
	servers: new ServersController(),
	parameters: new ParametersController(),
	pools: new PoolsController(),
	auth: new AuthController(),
	geo: new GeoController(),
};

app.use("/api", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); res.vary("Authorization"); next(); });
app.use("/api/instances/:clientName/query", requireInternalTransport);
app.use("/api/instances/:clientName/query-once", requireInternalTransport);
app.get("/_internal/transport-probe", transportProbe);
app.get("/api/instances/_internal/transport-probe", transportProbe);
app.get("/health", (_req, res) => res.json({ service: "instances", catalogBoundary: CATALOG_BOUNDARY_MARKER }));
app.use(createCrmRegistrationRouter());
app.use(createCatalogOrderingRouter());
app.use(createOdimSatisfactionQuestionRouter());
app.use(createOdimAdministrationActionsRouter());
app.use(createOdimProposalActionsRouter());
app.use(createOdimScheduleActionsRouter());
app.use("/api/internal/admin", express.json({ limit: "1mb" }));
app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ limit: "20mb", extended: true }));
app.use(cors());
app.use(createAdminRouter());
app.use(adminParserError);
app.use(createOperationalLogRetentionRouter());
app.use(controllers.auth.router);
app.use(controllers.instances.router);
app.use(controllers.servers.router);
app.use(controllers.parameters.router);
app.use(controllers.pools.router);
app.use(controllers.geo.router);

logRoutes(
	"",
	Object.values(controllers).map((c) => c.router),
);

app.use((err: Error, req: Request, _res: Response, next: NextFunction) => {
	Logger.error(req.url, err);
	next(err);
});

app.use(handleRequestError);

app.listen(appPort, () => {
	console.log(`App is running on port ${appPort}`);
	startZeroTierRecovery();
});
