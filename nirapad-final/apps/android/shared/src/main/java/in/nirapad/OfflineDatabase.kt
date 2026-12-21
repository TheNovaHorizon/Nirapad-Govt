package in.nirapad.shared

import android.content.Context
import androidx.room.Dao
import androidx.room.Database
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Room
import androidx.room.RoomDatabase
import net.sqlcipher.database.SQLiteDatabase
import net.sqlcipher.database.SupportFactory

@Entity(tableName = "offline_outbox")
data class OutboxRow(
    @PrimaryKey val clientId: String,
    val payloadJson: String,
    val payloadSha256: String,
    val createdAtEpochMs: Long,
    val syncState: String,
)

@Dao
interface OutboxDao {
    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun enqueue(row: OutboxRow)

    @Query("SELECT * FROM offline_outbox WHERE syncState = 'pending' ORDER BY createdAtEpochMs")
    suspend fun pending(): List<OutboxRow>

    @Query("SELECT * FROM offline_outbox WHERE syncState = 'conflict' ORDER BY createdAtEpochMs")
    suspend fun conflicts(): List<OutboxRow>

    @Query("UPDATE offline_outbox SET syncState = :syncState WHERE clientId = :clientId")
    suspend fun updateSyncState(clientId: String, syncState: String)

    @Query("DELETE FROM offline_outbox WHERE clientId = :clientId")
    suspend fun remove(clientId: String)
}

@Database(entities = [OutboxRow::class], version = 1, exportSchema = true)
abstract class OfflineDatabase : RoomDatabase() {
    abstract fun outbox(): OutboxDao

    companion object {
        fun open(context: Context, passphrase: ByteArray): OfflineDatabase {
            require(passphrase.size >= 32) { "A key from the platform secure store is required" }
            val factory = SupportFactory(passphrase.copyOf())
            return Room.databaseBuilder(context, OfflineDatabase::class.java, "nirapad-offline.db")
                .openHelperFactory(factory)
                .build()
        }
    }
}

