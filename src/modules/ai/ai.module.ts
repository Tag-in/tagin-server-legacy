import { Module } from '@nestjs/common';
import { AiController } from './controllers/ai.controller.js';
import { AiRelayService } from './services/ai-relay.service.js';

@Module({
  controllers: [AiController],
  providers: [AiRelayService],
})
export class AiModule {}
