import { installScanWorker } from "../../feature-api/scan-worker";
import { reconstruct } from "./hull";

installScanWorker(reconstruct);
