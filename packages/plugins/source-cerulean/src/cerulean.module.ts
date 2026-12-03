import { Module } from '@nestjs/common';
import { CeruleanService } from './cerulean.service';

@Module({
  providers: [CeruleanService],
  exports: [CeruleanService],
})
export class CeruleanModule {}
