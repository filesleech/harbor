use sea_orm_migration::{prelude::*, schema::*};

pub struct Migration;

impl MigrationName for Migration {
    fn name(&self) -> &str {
        "m20260707_191447_add_reply_counts_table"
    }
}

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if manager.has_table("reply_counts").await? {
            return Ok(());
        }

        let mut reply_counts = Table::create();
        reply_counts
            .table(Alias::new("reply_counts"))
            .if_not_exists()
            // The event key of the post whose replies we're counting:
            .col(small_integer(Alias::new("event_key_collection")))
            .col(string(Alias::new("event_key_identity")))
            .col(small_integer(Alias::new("event_key_public_key_type")))
            .col(binary(Alias::new("event_key_public_key")))
            .col(big_integer(Alias::new("event_key_sequence")))
            // Our estimated reply count:
            .col(big_integer(Alias::new("reply_count")).default(0))
            // Use the event key as the primary key for this table:
            .primary_key(
                Index::create()
                    .col(Alias::new("event_key_collection"))
                    .col(Alias::new("event_key_identity"))
                    .col(Alias::new("event_key_public_key_type"))
                    .col(Alias::new("event_key_public_key"))
                    .col(Alias::new("event_key_sequence")),
            );

        manager.create_table(reply_counts.to_owned()).await?;

        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .if_exists()
                    .table(Alias::new("reply_counts"))
                    .to_owned(),
            )
            .await
    }
}
