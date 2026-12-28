// Loaded before every test file (npm test). UMS starts with every way in off
// (src/installation.js), which most tests aren't about: they need a school whose
// staff are invited and whose pupils join by class link. So the tests start with
// Guest, Teacher and School on; test/all-flows-off.test.js checks them off.
import { _setInstallation, readInstallation } from "../src/installation.js";

_setInstallation({ ...readInstallation(), guest: true, teacher: true, school: true });
