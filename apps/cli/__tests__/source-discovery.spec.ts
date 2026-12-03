import { Test } from '@nestjs/testing';
import { Site } from '@ever-jobs/models';
import { PluginRegistry } from '@ever-jobs/plugin';
import { CeruleanService } from '@ever-jobs/source-cerulean';
import { CliModule } from '../src/cli.module';

describe('CLI source discovery', () => {
  it('starts with its search dependencies and registers the Cerulean source', async () => {
    const cli = await Test.createTestingModule({ imports: [CliModule] }).compile();
    try {
      await cli.init();
      expect(cli.get(PluginRegistry).getScraper(Site.CERULEAN)).toBeInstanceOf(CeruleanService);
    } finally {
      await cli.close();
    }
  });
});
