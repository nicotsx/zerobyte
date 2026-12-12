# Third-Party Software Licenses and Attributions

This software includes the following third-party components that are subject to separate license terms:

## Restic

- **Version**: [Specify the version you're shipping]
- **Copyright**: Copyright (c) 2014, Alexander Neumann <alexander@bumpern.de>
- **License**: BSD 2-Clause License
- **Status**: Included unchanged
- **Source**: https://github.com/restic/restic
- **Full License Text**: See [LICENSES/BSD-2-Clause-Restic.txt](LICENSES/BSD-2-Clause-Restic.txt)

Restic is a backup program that is fast, secure, and efficient. It's included in this distribution as-is without any modifications.

## Bubblewrap

Native Linux agent releases include a separate, statically linked [Bubblewrap](https://github.com/containers/bubblewrap) executable built from the unmodified upstream source under LGPL-2.1-or-later. The Docker agent image does not include Bubblewrap.

Copyright (C) 2016 Alexander Larsson. Additional copyright notices are in the upstream source. Each agent release provides the corresponding source in `zerobyte-agent-bubblewrap-source.tar.xz` and the license text in the agent's `.LICENSE.txt` file. The build recipe is [bubblewrap.Dockerfile](apps/agent/scripts/bubblewrap.Dockerfile).

The executable includes [libcap](LICENSES/BSD-3-Clause-libcap.txt) under the BSD 3-Clause License and [musl](LICENSES/MIT-musl.txt) under its MIT license.

---

## License Information

The main source code of this project is licensed under the GNU Affero General Public License v3. See the [LICENSE](LICENSE) file for details.

Each third-party component retains its original copyright and license. When distributing this software:

1. The original license of each component must be preserved
2. Copyright notices must be retained
3. A notice of changes (if any) must be provided for modified components
4. The original license file should be included with distributions

For more information about a specific component's license, refer to the corresponding license file in the [LICENSES/](LICENSES/) directory.
