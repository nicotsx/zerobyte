import { aroundEach } from "vitest";
import { localVolumeHost } from "~/server/modules/volumes/volume-host/local";
import { VolumeHost } from "~/server/modules/volumes/volume-host/service";
import { withTestService } from "./application-context";

export const withLocalVolumeHost = <A>(run: () => A) => withTestService(VolumeHost, localVolumeHost, run);

export const useLocalVolumeHost = () => aroundEach(withLocalVolumeHost);
