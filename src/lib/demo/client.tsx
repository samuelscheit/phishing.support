import { hydrateRoot } from "react-dom/client";
import { DemoView, type DemoPage } from "./view";

const page: DemoPage = JSON.parse(document.getElementById("demo-data")!.textContent!);
hydrateRoot(document.getElementById("app")!, <DemoView {...page} />);
